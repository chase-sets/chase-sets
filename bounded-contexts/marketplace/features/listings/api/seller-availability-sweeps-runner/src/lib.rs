//! Marketplace's two seller availability sweeps as leased scheduled jobs: the
//! restore sweep makes a seller available again at the instant they chose, and
//! the away window sweep makes one unavailable when their scheduled window
//! starts. Each decides from the seller's whole availability stream, as the
//! incumbent's command handler does. See the README for what differs.
use chase_sets_projection_runner::{
    Fact, js,
    time::{self, Parsed},
};
use serde_json::{Value, json};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const DISABLED: &str = "marketplace.seller-listing-availability.disabled";
pub const ENABLED: &str = "marketplace.seller-listing-availability.enabled";
pub const OFFERS_DISABLED: &str = "marketplace.seller-listing-availability.offers-disabled";
pub const OFFERS_ENABLED: &str = "marketplace.seller-listing-availability.offers-enabled";
pub const WINDOW_SCHEDULED: &str = "marketplace.seller-listing-availability.away-window-scheduled";
pub const WINDOW_CANCELLED: &str = "marketplace.seller-listing-availability.away-window-cancelled";
const COMMITMENT_CHECKED: &str = "marketplace.seller-listing-availability.commitment-checked";

/// The most accounts one sweep reads, as the worker asks (`limit: 100`).
pub const LIMIT: i64 = 100;

/// Why a command appends nothing and ends its sweep.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's command or fold throws.
    Refused,
    /// A time this port does not read as V8 does. It stops rather than guess.
    Time,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Listings,
    Offers,
}

impl Side {
    pub const BOTH: [Self; 2] = [Self::Listings, Self::Offers];

    pub fn scope(self) -> &'static str {
        match self {
            Self::Listings => "listings",
            Self::Offers => "offers",
        }
    }
}

/// `EnableSellerListingAvailability` for one side a seller's row shows as due.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Restore {
    /// As stored. The stream is named by it; the payload trims it.
    pub account: String,
    pub side: Side,
    /// PostgreSQL's text of the resume instant that was read as due.
    pub due: String,
}

/// `DisableSellerListingAvailability` for a window whose start has passed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AwayStart {
    /// As stored. The stream is named by it; the payload trims it.
    pub account: String,
    /// PostgreSQL's text of the window's instants.
    pub starts: String,
    pub ends: Option<String>,
    pub reason: Option<String>,
    pub scope: Option<String>,
}

pub type Decided = Vec<(&'static str, Value)>;

pub fn stream(account: &str) -> String {
    format!("marketplace.seller-listing-availability-{account}")
}

/// The event that makes the side available again at `now`, unless the seller
/// has done so, or moved the instant, since the row was read.
pub fn restore(history: &[Fact], command: &Restore, now: &str) -> Result<Decided, Stop> {
    let state = State::of(history)?;
    let account = account(&command.account)?;
    let Some(away) = state.side(command.side) else {
        return Ok(Vec::new());
    };
    if !same_instant(Some(&command.due), away.until)? {
        return Ok(Vec::new());
    }
    let kind = match command.side {
        Side::Listings => ENABLED,
        Side::Offers => OFFERS_ENABLED,
    };
    let payload = json!({ "accountId": account, "enabledAt": now, "enabledBy": "scheduled" });
    Ok(vec![(kind, payload)])
}

/// The events that start the window, one for each side it covers, unless the
/// seller has cancelled or replaced it since the row was read. The time away is
/// dated from the window's start as PostgreSQL rendered it, however late the
/// sweep runs.
pub fn start(history: &[Fact], command: &AwayStart) -> Result<Decided, Stop> {
    let state = State::of(history)?;
    let account = account(&command.account)?;
    let starts = js::trim(&command.starts);
    let pending = state.window.as_ref();
    if !same_instant(Some(&command.starts), pending.and_then(|w| w.starts))? {
        return Ok(Vec::new());
    }
    let until = instant(command.ends.as_deref())?;
    let scope = command.scope.as_deref().unwrap_or("listings");
    let reason = command.reason.as_deref().map_or(Value::Null, Value::from);
    let unchanged = match pending {
        Some(window) => {
            window.scope == scope
                && window.reason == Some(&reason)
                && same_instant(until.as_deref(), window.ends)?
        }
        None => false,
    };
    if !unchanged {
        return Ok(Vec::new());
    }
    if let Some(until) = &until {
        match (time::parse(until), time::parse(starts)) {
            (Parsed::Ms(until), Parsed::Ms(starts)) if until > starts => {}
            (Parsed::Unknown, _) | (_, Parsed::Unknown) => return Err(Stop::Time),
            _ => return Err(Stop::Refused),
        }
    }
    // The instant is an ISO time, so its first ten characters are its UTC day.
    let on = until
        .as_deref()
        .map_or(Value::Null, |at| Value::from(&at[..10]));
    let until = until.map_or(Value::Null, Value::from);
    let mut events = Vec::new();
    for side in Side::BOTH {
        if scope != "both" && scope != side.scope() {
            continue;
        }
        let standing = state.side(side).is_some_and(|away| {
            away.reason == Some(&reason) && away.on == Some(&on) && away.until == Some(&until)
        });
        if standing {
            continue;
        }
        let kind = match side {
            Side::Listings => DISABLED,
            Side::Offers => OFFERS_DISABLED,
        };
        events.push((
            kind,
            json!({
                "accountId": account,
                "reasonCategory": reason,
                "availableAgainOn": on,
                "availableAgainAt": until,
                "disabledAt": starts,
                "disabledBy": "scheduled",
            }),
        ));
    }
    Ok(events)
}

/// The sides that are away and the pending window, after
/// `evolveSellerListingAvailability` over a complete stream. The platform API decides from it what a
/// seller asks of their own.
#[derive(Default)]
pub struct State<'a> {
    pub listings: Option<Away<'a>>,
    pub offers: Option<Away<'a>>,
    pub window: Option<Window<'a>>,
}

/// What a side was made unavailable with. A member its fact lacks is `None`,
/// JavaScript's `undefined`, which is not `null`.
#[derive(Clone, Copy)]
pub struct Away<'a> {
    pub reason: Option<&'a Value>,
    pub on: Option<&'a Value>,
    pub until: Option<&'a Value>,
}

pub struct Window<'a> {
    pub starts: Option<&'a Value>,
    pub ends: Option<&'a Value>,
    pub reason: Option<&'a Value>,
    /// `scope ?? "listings"`.
    pub scope: &'a str,
}

impl<'a> State<'a> {
    pub fn side(&self, side: Side) -> Option<Away<'a>> {
        match side {
            Side::Listings => self.listings,
            Side::Offers => self.offers,
        }
    }

    pub fn of(history: &'a [Fact]) -> Result<Self, Stop> {
        let mut state = Self::default();
        for event in history {
            let data = event.payload.as_object().ok_or(Stop::Refused)?;
            let away = Away {
                reason: data.get("reasonCategory"),
                on: data.get("availableAgainOn"),
                until: data.get("availableAgainAt"),
            };
            match event.kind.as_str() {
                DISABLED => {
                    state.listings = Some(Away {
                        // A fact from before this member existed reads as null.
                        until: away.until.or(Some(&Value::Null)),
                        ..away
                    });
                    let kept = data.get("preserveOtherSide") == Some(&Value::Bool(true));
                    state.window = state
                        .window
                        .filter(|window| kept && ["offers", "both"].contains(&window.scope))
                        .map(|window| Window {
                            scope: "offers",
                            ..window
                        });
                }
                ENABLED => state.listings = None,
                OFFERS_DISABLED => {
                    state.offers = Some(away);
                    state.window = None;
                }
                OFFERS_ENABLED => state.offers = None,
                WINDOW_SCHEDULED => {
                    state.window = Some(Window {
                        starts: data.get("startsAt"),
                        ends: data.get("endsAt"),
                        reason: data.get("reasonCategory"),
                        scope: match data.get("scope") {
                            None | Some(Value::Null) => "listings",
                            Some(scope) => scope.as_str().ok_or(Stop::Refused)?,
                        },
                    });
                }
                WINDOW_CANCELLED => state.window = None,
                COMMITMENT_CHECKED => {}
                _ => return Err(Stop::Refused),
            }
        }
        Ok(state)
    }
}

/// `normalizeAccountId`.
fn account(account: &str) -> Result<&str, Stop> {
    Some(js::trim(account))
        .filter(|account| !account.is_empty())
        .ok_or(Stop::Refused)
}

/// `normalizeAvailableAgainAt`.
fn instant(text: Option<&str>) -> Result<Option<String>, Stop> {
    let Some(text) = text.map(js::trim).filter(|text| !text.is_empty()) else {
        return Ok(None);
    };
    match time::parse(text) {
        Parsed::Ms(ms) => time::iso(ms).ok_or(Stop::Time).map(Some),
        Parsed::NaN => Err(Stop::Refused),
        Parsed::Unknown => Err(Stop::Time),
    }
}

/// `sameInstant` of a text and a stored member: by value, so PostgreSQL's
/// rendering of an instant equals the ISO text the fact holds.
fn same_instant(a: Option<&str>, b: Option<&Value>) -> Result<bool, Stop> {
    let b = match b {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.as_str()),
        Some(_) => return Err(Stop::Time),
    };
    let (Some(a), Some(b)) = (a, b) else {
        return Ok(a.is_none() && b.is_none());
    };
    match (time::parse(a), time::parse(b)) {
        (Parsed::Unknown, _) | (_, Parsed::Unknown) => Err(Stop::Time),
        (Parsed::Ms(a), Parsed::Ms(b)) => Ok(a == b),
        _ => Ok(false),
    }
}
