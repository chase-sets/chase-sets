//! What a buyer's checkout keeps of a seller's stock while the buyer pays:
//! `inventoryCheckoutReservationRoutes` of `holds/api/route.ts`. A hold lasts 15 minutes, and up to three
//! times 5 more. The buyer asks, and the stock, the events and the receipts are the seller's.

use crate::{
    Row,
    acquired::{clock, intended},
    checkout_sessions::{Authority, Checkout, Line},
    counted, digest,
    holds::{self, CANCELLED, CREATE, Keeping, NOT_ACTIVE, RELEASE, TOO_MANY},
    mutations::{self, Attempt, Making, Step, Stop, Work, event},
    refused, stock, text as column,
};
use chase_sets_api_mounts::{
    Answer, Call, Caller, Commits, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Trace, now, room};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::{
    js,
    postgres::row::node_row,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const FIELDS: [&str; 6] = [
    "checkoutSessionId",
    "lineKey",
    "inventoryItemId",
    "sellerAccountId",
    "quantity",
    "reservationAttempt",
];
const BATCH_FIELDS: [&str; 2] = ["checkoutSessionId", "lines"];
const LINE_FIELDS: [&str; 6] = [
    "mutationAttemptId",
    "lineKey",
    "inventoryItemId",
    "sellerAccountId",
    "quantity",
    "reservationAttempt",
];
const RELEASE_FIELDS: [&str; 3] = ["checkoutSessionId", "lineKey", "sellerAccountId"];

const FIRST_MS: i64 = 15 * 60 * 1000;
const MORE_MS: i64 = 5 * 60 * 1000;
const MOST_EXTENSIONS: usize = 3;
/// How many lines one request may name, and how long after its begin another is still started.
pub const MOST_LINES: usize = 50;
pub const LONGEST: Duration = Duration::from_secs(10);
/// How many names are tried for a hold whose earlier ones are taken.
const NAMES: i64 = 25;
const SAFE: f64 = 9_007_199_254_740_991.0;

const PURPOSE: &str = "checkout";
const REASON: &str = "Checkout reservation";
const LAPSED: &str = "checkout-expired";
const EXPIRED: &str = "inventory.hold.expired";

const UNAVAILABLE: &str = "checkout_reservation_unavailable";
const NOT_FOUND: &str = "checkout_reservation_not_found";
const NO_MORE_TIME: &str = "checkout_reservation_extension_unavailable";
const NOT_RELEASED: &str = "checkout_reservation_release_unavailable";
pub const NOT_KEPT_TEXT: &str = "Checkout reservation is unavailable.";
pub const NO_MORE_TIME_TEXT: &str = "Checkout reservation extension is unavailable.";
pub const NOT_RELEASED_TEXT: &str = "Checkout reservation release is unavailable.";

pub const DIFFERENT: &str = "Checkout reservation already exists for different stock.";
pub const EXHAUSTED: &str = "Checkout reservation attempts are exhausted.";
pub const TAKEN: &str = "Inventory hold already exists for different stock.";
pub const NOT_VALID: &str = "Inventory mutation quantity must be a safe integer.";
pub const NO_LINE: &str = "Checkout inventory holds require a line key.";
pub const NOT_EXTENDABLE: &str = "Only active checkout inventory holds can be extended.";
pub const NO_MORE: &str = "Checkout reservation extension limit reached.";
pub const NOT_LATER: &str = "Checkout reservation extension must move expiry later.";

const COLUMNS: &str = "SELECT account_id, item_id, quantity::bigint AS quantity, purpose, source_ref, expires_at, \
    status, extension_count FROM inventory_holds";
const OF_SELLER: &str = "hold_id = $1 AND account_id = $2";
const OF_CHECKOUT: &str =
    "hold_id = $1 AND purpose = 'checkout' AND source_ref ->> 'checkoutSessionId' = $2";
/// `listDueInventoryCheckoutHolds` of one seller. The list can be behind the holds.
pub const DUE: &str = "SELECT hold_id FROM inventory_holds \
    WHERE status = 'active' AND purpose = 'checkout' AND expires_at <= $1::text::timestamptz AND account_id = $2 \
    ORDER BY expires_at ASC, hold_id ASC LIMIT 100";

/// What a checkout asks to keep.
#[derive(Debug, PartialEq)]
struct Reserving {
    session: String,
    line: String,
    item: String,
    seller: String,
    quantity: f64,
    /// Which of its holds for the line this is.
    attempt: f64,
}

/// `parseTypedIdBoundary`
fn named(body: &Value, field: &str, prefix: &str) -> Result<String, Stop> {
    let id = js::trim(body.get(field).and_then(Value::as_str).unwrap_or_default());
    if id.starts_with(prefix) {
        return Ok(id.to_owned());
    }
    let refused = refused(&format!("{field} must start with {prefix}."));
    Err(Stop::Told(Box::new(refused)))
}

fn session_of(body: &Value) -> Result<String, Stop> {
    named(body, "checkoutSessionId", "chk_")
}

impl Reserving {
    fn read(session: &str, body: &Value) -> Result<Self, Stop> {
        let no_text = || Failed("a field that has no text".into());
        let line = coerce::text(body.get("lineKey")).ok_or_else(no_text)?;
        let item = named(body, "inventoryItemId", "inv_")?;
        let seller = named(body, "sellerAccountId", "acc_")?;
        let number = |field: &str, usual: i64| {
            let given = body.get(field).filter(|given| !given.is_null());
            coerce::number(given.unwrap_or(&json!(usual))).ok_or_else(no_text)
        };
        let quantity = number("quantity", 0)?;
        let attempt = number("reservationAttempt", 1)?;
        let attempt = if attempt.is_finite() { attempt } else { 1.0 };
        Ok(Self {
            session: session.to_owned(),
            line: js::trim(&line).to_owned(),
            item,
            seller,
            quantity,
            attempt: attempt.trunc().max(1.0),
        })
    }

    fn line(&self) -> Line<'_> {
        Line {
            key: &self.line,
            item: &self.item,
            quantity: self.quantity,
        }
    }

    /// `checkoutReservationHoldId`: the same line gets the same hold, however often it is asked for.
    fn hold(&self, attempt: i64) -> String {
        let mut of = json!({
            "schema": "inventory.checkout-reservation.v1",
            "checkoutSessionId": self.session,
            "lineKey": self.line,
            "inventoryItemId": self.item,
        });
        if attempt > 1 {
            of["reservationAttempt"] = attempt.into();
        }
        format!("hld_checkout_{}", &digest(&js::stringify(&of))[..32])
    }

    fn source(&self) -> Value {
        json!({ "checkoutSessionId": self.session, "lineKey": self.line })
    }

    /// `normalizeInventoryMutationIntent`
    fn intent(&self, quantity: i64, hold: &str, expires: Option<&str>) -> Value {
        json!({
            "holdId": hold,
            "accountId": self.seller,
            "itemId": self.item,
            "quantity": quantity,
            "reason": REASON,
            "notes": null,
            "purpose": PURPOSE,
            "sourceRef": self.source(),
            "expiresAt": expires,
        })
    }

    /// Whether a hold that is listed is the one that is asked for.
    fn is(&self, hold: &Listed, quantity: i64) -> bool {
        hold.is_for_checkout
            && hold.item == self.item
            && hold.quantity == quantity
            && hold.session.as_deref() == Some(&self.session)
            && hold.line.as_deref() == Some(&self.line)
    }
}

/// A hold as the list shows it.
#[derive(Debug, PartialEq)]
struct Listed {
    seller: String,
    item: String,
    quantity: i64,
    is_for_checkout: bool,
    session: Option<String>,
    line: Option<String>,
    expires: Value,
    status: String,
    extensions: Value,
}

impl Listed {
    fn read(row: &Row) -> Result<Self, Failed> {
        let named = |name: &str| row["source_ref"][name].as_str().map(str::to_owned);
        Ok(Self {
            seller: column(row, "account_id")?.to_owned(),
            item: column(row, "item_id")?.to_owned(),
            quantity: counted(Some(row), "quantity")?,
            is_for_checkout: column(row, "purpose")? == PURPOSE,
            session: named("checkoutSessionId"),
            line: named("lineKey"),
            expires: row["expires_at"].clone(),
            status: column(row, "status")?.to_owned(),
            extensions: row["extension_count"].clone(),
        })
    }

    fn is_active(&self) -> bool {
        self.status == "active"
    }

    /// `checkoutReservationIsCurrent`, which reads the time a hold ends at to the second.
    fn is_current(&self, at: i64) -> bool {
        let until = self.expires.as_str().map(time::parse);
        let is_later = matches!(until, Some(Parsed::Ms(ms)) if ms - ms.rem_euclid(1000) > at);
        self.is_active() && is_later
    }

    /// As its checkout is told of it.
    fn told(&self, hold: &str, line: &str, status: &str) -> Value {
        json!({
            "holdId": hold,
            "sellerAccountId": self.seller,
            "inventoryItemId": self.item,
            "lineKey": line,
            "quantity": self.quantity,
            "expiresAt": self.expires,
            "extensionCount": self.extensions,
            "status": status,
        })
    }
}

/// What Inventory itself refuses is told alike. What nobody knows is no refusal: where another change was
/// first, took too long or got no answer to its COMMIT, it may be done all the same, and the checkout looks up what
/// became of its attempt.
fn declined(stop: Stop, code: &str, message: &str) -> Result<Answer, Failed> {
    match stop {
        Stop::Failed(failed) => Err(failed),
        Stop::Overtaken(why) | Stop::Unconfirmed(why) => Err(Failed(why.into())),
        _ => Ok(Answer::error(StatusCode::CONFLICT, code, message)),
    }
}

fn missing(code: &str) -> Answer {
    Answer::refused(StatusCode::NOT_FOUND, code, None)
}

fn iso(ms: i64) -> Result<String, Failed> {
    time::iso(ms).ok_or(Failed("a clock that tells no time".into()))
}

/// `POST /checkout-reservations`
pub async fn reserve(dbs: [&Pool; 2], checkout: &Pool, call: Call) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let name = call.header(mutations::NAMED);
    let (attempt, body) = match mutations::asked(call.body, name, &FIELDS, |_| true).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let of = session_of(&body).and_then(|session| Reserving::read(&session, &body));
    let of = match of {
        Ok(of) => of,
        Err(stop) => return stop.answer(),
    };
    let asking = Asking {
        dbs,
        checkout,
        caller: &caller,
        trace: call.trace,
        commits: &call.commits,
    };
    let checkout = Checkout::read(checkout, &caller, &of.session).await?;
    asking.keep(&attempt, &of, &checkout).await
}

/// `POST /checkout-reservations/batch`: the same as one request for each line, in their order, with the
/// checkout read once for all. Each line is a change of its own, with its own attempt.
pub async fn reserve_all(dbs: [&Pool; 2], checkout: &Pool, call: Call) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let asked = mutations::closed_body(call.body, |body| {
        mutations::closed(body, &BATCH_FIELDS)?;
        attempts_of(body)
    });
    let (attempts, body) = match asked.await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let lines = session_of(&body).and_then(|session| {
        let lines = body["lines"].as_array().into_iter().flatten();
        let lines = lines.map(|line| Reserving::read(&session, line));
        Ok((session.clone(), lines.collect::<Result<Vec<_>, _>>()?))
    });
    let (session, lines) = match lines {
        Ok(lines) => lines,
        Err(stop) => return stop.answer(),
    };
    let asking = Asking {
        dbs,
        checkout,
        caller: &caller,
        trace: call.trace,
        commits: &call.commits,
    };
    let begun = Instant::now();
    let checkout = Checkout::read(checkout, &caller, &session).await;
    let mut results = Vec::with_capacity(lines.len());
    let mut is_over = false;
    for (of, attempt) in lines.iter().zip(&attempts) {
        // The first is always tried, so asking again always gets further.
        if is_over || (!results.is_empty() && begun.elapsed() >= LONGEST) {
            results.push(json!({ "outcome": "not-tried" }));
            continue;
        }
        let answer = match &checkout {
            // What was read for one line is done with when the next begins.
            Ok(checkout) => room::step(asking.keep(attempt, of, checkout)).await,
            Err(failed) => Err(failed.clone()),
        };
        let (result, goes_on) = became(answer);
        results.push(result);
        is_over = !goes_on;
    }
    Ok(Answer::ok(json!({ "results": results })))
}

/// The attempt each line of a batch names, once none of them says anything that is not known.
fn attempts_of(body: &Value) -> Option<Vec<Attempt>> {
    let lines = body.get("lines")?.as_array()?;
    if lines.is_empty() || lines.len() > MOST_LINES {
        return None;
    }
    let attempts = lines.iter().map(|line| {
        let named = mutations::closed(line, &LINE_FIELDS)?.get("mutationAttemptId")?;
        mutations::attempt(named.as_str().map(str::to_owned))
    });
    attempts.collect()
}

/// What a batch tells of a line, and whether the next is tried. Stock somebody else took leaves the other
/// lines to ask for. Anything else ends it.
fn became(answer: Result<Answer, Failed>) -> (Value, bool) {
    match answer {
        Ok(answer) if answer.status == StatusCode::CREATED => {
            let held = json!({ "outcome": "held", "reservation": answer.body });
            (held, true)
        }
        Ok(answer) => {
            let goes_on = answer.status == StatusCode::CONFLICT
                && answer.body["error"]["code"] == UNAVAILABLE;
            let refused = json!({
                "outcome": "refused",
                "status": answer.status.as_u16(),
                "body": answer.body,
            });
            (refused, goes_on)
        }
        Err(Failed(why)) => {
            tracing::error!(%why, "A checkout's line may be held or not.");
            (json!({ "outcome": "unconfirmed" }), false)
        }
    }
}

fn unkept(stop: Stop) -> Result<Answer, Failed> {
    declined(stop, "validation_failed", NOT_KEPT_TEXT)
}

async fn take(work: &mut Work<'_>, of: &Reserving, is_open: bool, at: i64) -> Result<Value, Stop> {
    let quantity = whole(&json!(of.quantity)).filter(|quantity| *quantity > 0);
    let quantity = quantity.ok_or(Stop::refused(NOT_VALID))?;
    if of.attempt > SAFE - NAMES as f64 {
        return Err(Stop::refused(EXHAUSTED));
    }
    let first = of.attempt as i64;
    let step = Step {
        path: "",
        family: CREATE,
        target: &format!("{}/{}/{first}", of.session, of.line),
        intent: of.intent(quantity, &of.hold(first), None),
    };
    if let Some(result) = work.accept(&step).await? {
        return Ok(result);
    }
    if !is_open {
        return Err(Stop::refused(NOT_KEPT_TEXT));
    }
    end_lapsed(work, &of.seller, at).await?;
    let result = match find(work, of, quantity, first, at).await? {
        Found::Kept(told) => told,
        Found::Free(hold) => place(work, of, quantity, &hold, at).await?,
    };
    work.complete(&step, &result).await?;
    Ok(result)
}

/// `expireDueCheckoutHolds`: what this seller keeps for checkouts nobody came back to is free again.
async fn end_lapsed(work: &mut Work<'_>, seller: &str, at: i64) -> Result<(), Stop> {
    let since = iso(at)?;
    let of = [mutations::text(&since), mutations::text(&seller)];
    let due = work.session().query(DUE, &of).await?;
    let mut ended = 0;
    for row in &due {
        let id: String = crate::column(row, "hold_id")?;
        let history = stock::hold(work, &id).await?;
        // Its own events decide. One that is no longer lapsed, or that nobody can read, is left as it is.
        let Some(item) = history.placed_for(seller).map(|placed| placed.item) else {
            continue;
        };
        let is_over = history.until().is_some_and(|until| until <= at);
        if !is_over || !history.is_active(item, seller).is_ok_and(|is| is) {
            continue;
        }
        let step = Step {
            path: &format!("/expire-{ended}"),
            family: RELEASE,
            target: &id,
            intent: json!({ "accountId": seller, "holdId": id, "releaseReason": LAPSED }),
        };
        ended += 1;
        if work.accept(&step).await?.is_some() {
            continue;
        }
        stock::close(work, seller, item).await?;
        let expired = event(EXPIRED, json!({ "holdId": id, "expiredAt": since }));
        let stream = stock::hold_stream(&id);
        let version = work.append(stream, history.version(), expired).await?;
        let result = json!({ "holdId": id, "version": version });
        work.complete(&step, &result).await?;
    }
    Ok(())
}

enum Found {
    /// The line has its hold already.
    Kept(Value),
    /// The name of one it can have.
    Free(String),
}

async fn find(
    work: &mut Work<'_>,
    of: &Reserving,
    quantity: i64,
    first: i64,
    at: i64,
) -> Result<Found, Stop> {
    let sql = format!("{COLUMNS} WHERE {OF_SELLER}");
    for attempt in first..first + NAMES {
        let id = of.hold(attempt);
        let binds = [mutations::text(&id), mutations::text(&of.seller)];
        let rows = work.session().query(&sql, &binds).await?;
        let Some(row) = rows.first() else {
            return Ok(Found::Free(id));
        };
        let hold = Listed::read(&node_row(row).map_err(|_| rows::unread())?)?;
        // One whose time is up keeps nothing, even while it is still listed as active.
        if hold.is_current(at) {
            return if of.is(&hold, quantity) {
                Ok(Found::Kept(hold.told(&id, &of.line, "active")))
            } else {
                Err(Stop::refused(DIFFERENT))
            };
        }
    }
    Err(Stop::refused(EXHAUSTED))
}

async fn place(
    work: &mut Work<'_>,
    of: &Reserving,
    quantity: i64,
    hold: &str,
    at: i64,
) -> Result<Value, Stop> {
    let expires = iso(at + FIRST_MS)?;
    let step = Step {
        path: "/checkout-hold",
        family: CREATE,
        target: hold,
        intent: of.intent(quantity, hold, Some(&intended(&expires))),
    };
    if work.accept(&step).await?.is_none() {
        // Many buyers may want the same item at once. Each waits for the one before, and none is turned
        // away because another was first.
        stock::close(work, &of.seller, &of.item).await?;
        // The list can be behind the holds.
        if stock::hold(work, hold).await?.version() > 0 {
            return Err(Stop::refused(TAKEN));
        }
        if of.line.is_empty() {
            return Err(Stop::refused(NO_LINE));
        }
        let keeping = Keeping {
            hold,
            account: &of.seller,
            item: &of.item,
            quantity,
            reason: REASON,
            notes: None,
            purpose: PURPOSE,
            source: of.source(),
            expires: Some(&expires),
            is_closed: true,
        };
        let kept = holds::keep(work, &keeping).await?;
        work.complete(&step, &kept).await?;
    }
    Ok(json!({
        "holdId": hold,
        "sellerAccountId": of.seller,
        "inventoryItemId": of.item,
        "lineKey": of.line,
        "quantity": quantity,
        "expiresAt": expires,
        "extensionCount": 0,
        "status": "active",
    }))
}

/// A hold of a checkout's, for the buyer whose checkout it is.
struct Own {
    listed: Listed,
    line: String,
    authority: Authority,
}

async fn own(
    db: &Pool,
    checkout: &Pool,
    caller: &Caller,
    id: &str,
    body: &Value,
) -> Result<Option<Own>, Failed> {
    let session = body.get("checkoutSessionId").and_then(Value::as_str);
    let Some(session) = session.filter(|session| !js::trim(session).is_empty()) else {
        return Ok(None);
    };
    let sql = format!("{COLUMNS} WHERE {OF_CHECKOUT}");
    let binds = [Bind::Text(id), Bind::Text(session)];
    let Some(row) = rows::all(db, &sql, &binds).await?.pop() else {
        return Ok(None);
    };
    let listed = Listed::read(&row)?;
    let Some(line) = listed.line.clone() else {
        return Ok(None);
    };
    let of = Line {
        key: &line,
        item: &listed.item,
        quantity: listed.quantity as f64,
    };
    let checkout = Checkout::read(checkout, caller, session).await?;
    let authority = checkout.authority(of)?;
    let authority = authority.filter(|authority| authority.seller == listed.seller);
    Ok(authority.map(|authority| Own {
        listed,
        line,
        authority,
    }))
}

/// `POST /checkout-reservations/{id}/extend`
pub async fn extend(
    dbs: [&Pool; 2],
    checkout: &Pool,
    call: Call,
    id: &str,
) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body).unwrap_or_default(),
        Err(unread) if unread.status == StatusCode::PAYLOAD_TOO_LARGE => return Ok(unread),
        Err(_) => Value::Null,
    };
    let until = clock()? + MORE_MS;
    let Some(own) = own(dbs[0], checkout, &caller, id, &body).await? else {
        return Ok(missing(NOT_FOUND));
    };
    if !own.authority.is_open {
        return Ok(Answer::refused(StatusCode::CONFLICT, NO_MORE_TIME, None));
    }
    let seller = &own.listed.seller;
    let making = Making::new(dbs, &caller, call.trace, None, &call.commits, 0);
    let mut making = making.for_seller(seller);
    let done = async {
        if !own.listed.is_active() {
            return Err(Stop::refused(NOT_EXTENDABLE));
        }
        loop {
            let mut work = making.begin().await?;
            let done = prolong(&mut work, seller, id, until).await;
            if let Some(done) = making.finish(work, done).await? {
                return Ok(done);
            }
        }
    };
    match done.await {
        Ok(expires) => {
            let mut told = own.listed.told(id, &own.line, "active");
            told["expiresAt"] = expires.into();
            Ok(Answer::ok(told))
        }
        Err(stop) => declined(stop, NO_MORE_TIME, NO_MORE_TIME_TEXT),
    }
}

/// `extendCheckoutHold`
async fn prolong(work: &mut Work<'_>, seller: &str, id: &str, to: i64) -> Result<String, Stop> {
    let history = stock::hold(work, id).await?;
    let hold = history.placed_for(seller);
    let hold = hold.ok_or(Stop::refused(holds::NOT_FOUND))?;
    if !history.is_active(hold.item, seller)? {
        return Err(Stop::refused(NOT_ACTIVE));
    }
    let until = history.until().ok_or(Stop::refused(NOT_EXTENDABLE))?;
    if history.extensions() >= MOST_EXTENSIONS {
        return Err(Stop::refused(NO_MORE));
    }
    if to <= until {
        return Err(Stop::refused(NOT_LATER));
    }
    stock::close(work, seller, hold.item).await?;
    let expires = iso(to)?;
    let extended = json!({
        "holdId": id,
        "extendedAt": now(),
        "expiresAt": expires,
        "extensionCount": history.extensions() + 1,
    });
    let extended = event(stock::EXTENDED, extended);
    work.append(stock::hold_stream(id), history.version(), extended)
        .await?;
    Ok(expires)
}

/// `POST /checkout-reservations/{id}/release`
pub async fn release(
    dbs: [&Pool; 2],
    checkout: &Pool,
    call: Call,
    id: &str,
) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let name = call.header(mutations::NAMED);
    let (attempt, body) = match mutations::asked(call.body, name, &RELEASE_FIELDS, |_| true).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let asking = Asking {
        dbs,
        checkout,
        caller: &caller,
        trace: call.trace,
        commits: &call.commits,
    };
    asking.release(&attempt, &body, id).await
}

/// Who asks, and what a hold is let go in.
pub struct Asking<'a> {
    pub dbs: [&'a Pool; 2],
    pub checkout: &'a Pool,
    pub caller: &'a Caller,
    pub trace: Option<Trace>,
    pub commits: &'a Commits,
}

impl Asking<'_> {
    /// Keeps what a line wants, in a transaction of its own.
    async fn keep(
        &self,
        attempt: &Attempt,
        of: &Reserving,
        checkout: &Checkout<'_>,
    ) -> Result<Answer, Failed> {
        let at = clock()?;
        let authority = checkout.authority(of.line())?;
        let Some(authority) = authority.filter(|authority| authority.seller == of.seller) else {
            return Ok(missing(UNAVAILABLE));
        };
        let trace = self.trace.clone();
        let making = Making::new(self.dbs, self.caller, trace, Some(attempt), self.commits, 2);
        let mut making = making.for_seller(&of.seller);
        let done = async {
            loop {
                let mut work = making.begin().await?;
                let done = take(&mut work, of, authority.is_open, at).await;
                if let Some(done) = making.finish(work, done).await? {
                    return Ok::<_, Stop>(done);
                }
            }
        };
        match done.await {
            Ok(result) => Ok(Answer::new(StatusCode::CREATED, result)),
            // The buyer can take fewer, or none.
            Err(Stop::Refused(why)) if why == TOO_MANY => Ok(Answer::error(
                StatusCode::CONFLICT,
                UNAVAILABLE,
                NOT_KEPT_TEXT,
            )),
            Err(stop) => unkept(stop),
        }
    }

    pub async fn release(
        self,
        attempt: &Attempt,
        body: &Value,
        id: &str,
    ) -> Result<Answer, Failed> {
        let Self {
            dbs,
            checkout,
            caller,
            trace,
            commits,
        } = self;
        let Some(own) = own(dbs[0], checkout, caller, id, body).await? else {
            return Ok(missing(NOT_FOUND));
        };
        let making = Making::new(dbs, caller, trace, Some(attempt), commits, 0);
        let mut making = making.for_seller(&own.listed.seller);
        let done = async {
            loop {
                let mut work = making.begin().await?;
                let done = give_back(&mut work, &own, id).await;
                if let Some(done) = making.finish(work, done).await? {
                    return Ok::<_, Stop>(done);
                }
            }
        };
        match done.await {
            Ok(result) => Ok(Answer::ok(result)),
            Err(stop) => declined(stop, NOT_RELEASED, NOT_RELEASED_TEXT),
        }
    }
}

async fn give_back(work: &mut Work<'_>, own: &Own, id: &str) -> Result<Value, Stop> {
    let seller = &own.listed.seller;
    let step = Step {
        path: "",
        family: RELEASE,
        target: id,
        intent: json!({ "accountId": seller, "holdId": id, "releaseReason": CANCELLED }),
    };
    if let Some(result) = work.accept(&step).await? {
        return Ok(result);
    }
    // One that is over already is told as it is.
    let status = if own.listed.is_active() {
        holds::let_go(work, seller, id, "/checkout-release", CANCELLED).await?;
        "released"
    } else {
        &own.listed.status
    };
    let result = own.listed.told(id, &own.line, status);
    work.complete(&step, &result).await?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(more: Value) -> Result<Reserving, Stop> {
        let mut body = json!({
            "checkoutSessionId": " chk_1 ", "lineKey": " line_1 ", "inventoryItemId": "inv_1",
            "sellerAccountId": "acc_1", "quantity": 2,
        });
        let fields = body.as_object_mut().unwrap();
        fields.extend(more.as_object().unwrap().clone());
        Reserving::read(&session_of(&body)?, &body)
    }

    fn listed(expires: Value) -> Listed {
        Listed {
            seller: "acc_1".into(),
            item: "inv_1".into(),
            quantity: 2,
            is_for_checkout: true,
            session: Some("chk_1".into()),
            line: Some("line_1".into()),
            expires,
            status: "active".into(),
            extensions: json!(1),
        }
    }

    #[test]
    fn a_checkout_says_what_it_wants_and_of_whom() {
        let of = asked(json!({})).unwrap();
        assert_eq!((of.session.as_str(), of.line.as_str()), ("chk_1", "line_1"));
        assert_eq!((of.quantity, of.attempt), (2.0, 1.0));
        for (attempt, read) in [
            (json!(3.9), 3.0),
            (json!("2"), 2.0),
            (json!(0), 1.0),
            (json!(-4), 1.0),
            (json!("many"), 1.0),
            (Value::Null, 1.0),
        ] {
            let of = asked(json!({ "reservationAttempt": attempt })).unwrap();
            assert_eq!(of.attempt, read, "{attempt}");
        }
        for (field, prefix) in [
            ("checkoutSessionId", "chk_"),
            ("inventoryItemId", "inv_"),
            ("sellerAccountId", "acc_"),
        ] {
            for id in [json!("x"), json!(1), Value::Null] {
                let refused = asked(json!({ field: id })).unwrap_err().answer().unwrap();
                assert_eq!(refused.status, StatusCode::BAD_REQUEST);
                let message = format!("{field} must start with {prefix}.");
                assert_eq!(refused.body["error"]["message"], message);
            }
        }
        let odd = asked(json!({ "lineKey": { "toString": 1 } }));
        assert!(matches!(odd, Err(Stop::Failed(_))));
    }

    /// The text is the one `checkoutReservationHoldId` hashes.
    #[test]
    fn a_line_has_the_same_hold_however_often_it_asks() {
        let of = asked(json!({})).unwrap();
        let id = |more: &str| {
            let text = format!(
                r#"{{"schema":"inventory.checkout-reservation.v1","checkoutSessionId":"chk_1","lineKey":"line_1","inventoryItemId":"inv_1"{more}}}"#
            );
            format!("hld_checkout_{}", &digest(&text)[..32])
        };
        assert_eq!(of.hold(1), id(""));
        assert_eq!(of.hold(2), id(r#","reservationAttempt":2"#));
    }

    #[test]
    fn every_line_of_a_batch_names_its_own_attempt() {
        let id = mutations::tests::ID;
        let line = || json!({ "mutationAttemptId": id, "lineKey": "line_1" });
        let count = |lines: Value| attempts_of(&json!({ "lines": lines })).map(|all| all.len());
        assert_eq!(count(json!([line()])), Some(1));
        assert_eq!(count(vec![line(); MOST_LINES].into()), Some(MOST_LINES));
        for refused in [
            Value::Null,
            json!({ "0": line() }),
            json!([]),
            vec![line(); MOST_LINES + 1].into(),
            json!([line(), null]),
            json!([line(), { "lineKey": "line_1" }]),
            json!([line(), { "mutationAttemptId": "1" }]),
            json!([line(), { "mutationAttemptId": [id] }]),
            json!([line(), { "mutationAttemptId": id, "checkoutSessionId": "chk_1" }]),
        ] {
            assert_eq!(count(refused.clone()), None, "{refused}");
        }
        assert!(attempts_of(&json!({})).is_none());
    }

    #[test]
    fn only_stock_somebody_else_took_leaves_the_other_lines_to_ask_for() {
        let told = |answer| {
            let (result, goes_on) = became(answer);
            (result["outcome"].as_str().unwrap().to_owned(), goes_on)
        };
        let refused = |status, code| Ok(Answer::error(status, code, NOT_KEPT_TEXT));
        let kept = Answer::new(StatusCode::CREATED, json!({ "holdId": "hld_1" }));
        for (answer, outcome, goes_on) in [
            (Ok(kept), "held", true),
            (refused(StatusCode::CONFLICT, UNAVAILABLE), "refused", true),
            (
                refused(StatusCode::CONFLICT, "validation_failed"),
                "refused",
                false,
            ),
            (Ok(missing(UNAVAILABLE)), "refused", false),
            (Err(Failed("no answer".into())), "unconfirmed", false),
        ] {
            assert_eq!(told(answer), (outcome.to_owned(), goes_on));
        }
        let (refused, _) = became(Ok(missing(UNAVAILABLE)));
        let body = json!({ "error": { "code": UNAVAILABLE } });
        let whole = json!({ "outcome": "refused", "status": 404, "body": body });
        assert_eq!(refused, whole);
    }

    #[test]
    fn a_hold_keeps_something_until_the_second_it_ends_in() {
        let at = 1_798_000_000_000;
        let ends = |ms: i64| listed(json!(time::iso(at + ms).unwrap()));
        assert!(ends(1000).is_current(at));
        assert!(!ends(999).is_current(at));
        assert!(!ends(0).is_current(at));
        assert!(!listed(Value::Null).is_current(at));
        let mut over = ends(5000);
        over.status = "expired".into();
        assert!(!over.is_current(at));
    }

    #[test]
    fn a_hold_is_that_of_the_line_only_where_all_of_it_agrees() {
        let of = asked(json!({})).unwrap();
        assert!(of.is(&listed(Value::Null), 2));
        assert!(!of.is(&listed(Value::Null), 3));
        let changes: [fn(&mut Listed); 4] = [
            |hold| hold.item = "inv_2".into(),
            |hold| hold.is_for_checkout = false,
            |hold| hold.session = None,
            |hold| hold.line = Some("line_2".into()),
        ];
        for change in changes {
            let mut other = listed(Value::Null);
            change(&mut other);
            assert!(!of.is(&other, 2));
        }
    }

    #[test]
    fn only_what_is_known_not_to_be_done_is_a_refusal() {
        for stop in [Stop::refused(DIFFERENT), Stop::Reserved(vec![])] {
            let answer = declined(stop, NOT_RELEASED, NOT_RELEASED_TEXT).unwrap();
            assert_eq!(answer.status, StatusCode::CONFLICT);
            assert_eq!(answer.body["error"]["message"], NOT_RELEASED_TEXT);
        }
        let failed = Failed("the server closed the connection".into());
        assert!(declined(Stop::Failed(failed), NOT_RELEASED, NOT_RELEASED_TEXT).is_err());

        for stop in [Stop::refused(DIFFERENT), Stop::Reserved(vec![])] {
            let answer = unkept(stop).unwrap();
            assert_eq!(answer.status, StatusCode::CONFLICT);
            assert_eq!(answer.body["error"]["message"], NOT_KEPT_TEXT);
        }
        for why in [mutations::OVERTAKEN, mutations::TIMED_OUT] {
            for stop in [Stop::Overtaken, Stop::Unconfirmed] {
                let stop = || stop(why.into());
                assert!(declined(stop(), NO_MORE_TIME, NO_MORE_TIME_TEXT).is_err());
                assert!(unkept(stop()).is_err());
            }
        }
        assert_eq!(
            missing(NOT_FOUND).body,
            json!({ "error": { "code": NOT_FOUND } })
        );
    }
}
