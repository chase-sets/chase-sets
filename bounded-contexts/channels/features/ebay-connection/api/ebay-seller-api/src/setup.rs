//! What a seller chose at eBay for what is listed from here: their business policies there, and the eBay
//! location of each place they ship from (`setup-runtime.ts`, `setup-location.ts`).
//!
//! eBay is asked while no transaction is open. What a save goes by is therefore looked at once more in the
//! transaction that keeps it.

use crate::{
    By, CHANNELS, Done, Of, Sellers, Stop, UNAVAILABLE, chosen as standing_of, closed, finished,
    granted_to, now, setup_lists::Lists, within,
};
use chase_sets_channels_api::for_ebay::{Fence, Stop as Unopened};
use chase_sets_channels_connection_health_runner::{
    health::{Outcome, State, health_digest},
    postgres::{Health, Seen, policy_readable},
};
use chase_sets_channels_ebay::{Custody, Ebay, PROVIDER, Status, postgres::Grant, read_connection};
use chase_sets_channels_ebay_listing_check_runner::postgres::{
    self as checks,
    asking::{self, Intent, Wish, may_check_again},
    state::{head, scans},
};
use chase_sets_channels_ebay_setup_check_runner::{
    material::{KINDS, Kind},
    postgres::{check_again, problems, stored},
    problems::{Problem, current, find},
};
use chase_sets_channels_ebay_setup_runner::{
    ACTIVATED, Chosen, Pair, SELECTED, Selection, connection_stream, selection_stream,
};
use chase_sets_event_store::{Expected, room};
use chase_sets_inventory_api::for_ebay::{Place, ShipsFrom};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Error, Handler,
        append::{Context, Decided},
    },
    time,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};
use tokio::time::{Instant, timeout_at};

const INVALID: &str = "invalid-selection";
const CONFLICT: &str = "generation-conflict";
const NOT_ALLOWED: &str = "location-permission";
const NO_ADDRESS: &str = "location-address";
const UNCONFIRMED: &str = "location-unconfirmed";

/// How long eBay may take to list what there is, and how long where a save waits for it.
const LISTING: Duration = Duration::from_secs(20);
const SAVING: Duration = Duration::from_secs(12);
/// `locationCreationBudgetMs`: how long one save may make eBay locations. The next one makes those left.
const MAKING: Duration = Duration::from_secs(20);
/// What a seller lets us do at eBay when we may make a location there.
const PUBLISHING: &str = "inventoryPublication";
const LOCATION: &str = "/sell/inventory/v1/location/";
const PLACES: usize = 200;
/// `Number.MAX_SAFE_INTEGER`
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

pub const KEEP: &str = "INSERT INTO channels_ebay_seller_setup (connection_id,account_id,setup_generation,selection,selected_at)
            VALUES ($1,$2,$3,$4,$5::text::timestamptz) ON CONFLICT (connection_id) DO UPDATE SET setup_generation=EXCLUDED.setup_generation,selection=EXCLUDED.selection,selected_at=EXCLUDED.selected_at
            WHERE channels_ebay_seller_setup.account_id=EXCLUDED.account_id AND channels_ebay_seller_setup.setup_generation=$6 RETURNING connection_id";

/// What a seller sends (`SelectEbaySellerSetup`).
#[derive(Clone, Debug, PartialEq)]
struct Command {
    /// The choice they were shown, 0 for none.
    generation: i64,
    policies: Vec<(&'static str, String)>,
    /// Each place with its location at eBay. None asks for one to be made from the place.
    pairs: Vec<(String, Option<String>)>,
}

impl Command {
    /// `parseSetupCommand`
    fn read(sent: &Value) -> Option<Self> {
        let members = ["expectedSetupGeneration", "policies", "locationPairs"];
        let [generation, policies, pairs] = closed(sent, members)?;
        let is_one = |it: &f64| it.fract() == 0.0 && (0.0..MAX_SAFE).contains(it);
        let generation = generation.as_f64().filter(is_one)?;
        let (policies, pairs) = (policies.as_array()?, pairs.as_array()?);
        let policies: Option<Vec<_>> = policies.iter().map(policy).collect();
        let pairs: Option<Vec<_>> = pairs.iter().map(pair).collect();
        let (policies, pairs) = (policies?, pairs?);
        let kinds: HashSet<_> = policies.iter().map(|(kind, _)| kind).collect();
        let once: HashSet<_> = pairs.iter().collect();
        let fits = policies.len() == KINDS.len()
            && kinds.len() == KINDS.len()
            && (1..=PLACES).contains(&pairs.len())
            && once.len() == pairs.len();
        fits.then_some(Self {
            // A whole number up to MAX_SAFE_INTEGER is exact in both types.
            generation: generation as i64,
            policies,
            pairs,
        })
    }
}

fn policy(sent: &Value) -> Option<(&'static str, String)> {
    let [kind, id] = closed(sent, ["policyType", "policyId"])?;
    let kind = KINDS.iter().find(|known| kind == known.name)?;
    Some((kind.name, named(id)?))
}

fn pair(sent: &Value) -> Option<(String, Option<String>)> {
    let [place, key] = closed(sent, ["storageLocationId", "merchantLocationKey"])?;
    let key = match key {
        Value::Null => None,
        key => Some(named(key)?),
    };
    Some((named(place)?, key))
}

fn named(id: &Value) -> Option<String> {
    let id = id.as_str()?;
    let is_one = (1..=256).contains(&js::length(id)) && !id.contains(|it: char| it < ' ');
    is_one.then(|| id.to_owned())
}

fn kind(name: &str) -> Option<&'static Kind> {
    KINDS.iter().find(|kind| kind.name == name)
}

/// A seller's connection whose setup can be chosen, and what eBay is asked with for them.
struct Open {
    grant: Grant,
    /// How many events the connection has.
    version: i64,
}

/// `requireOpen`, with the credential it needs.
async fn open(handler: &Handler<'_>, of: &Of, custody: &Custody) -> Done<Open> {
    let grant = match granted_to(handler, custody, of).await? {
        Ok(grant) => grant,
        Err(why) => return Ok(Err(why)),
    };
    let history = handler
        .target_stream(&connection_stream(&of.connection))
        .await?;
    if history.is_empty() {
        return Ok(Err("connection-not-found"));
    }
    let Some(known) = read_connection(&history, &of.connection) else {
        return Ok(Err("invalid-input"));
    };
    if known.account != of.account {
        return Ok(Err("connection-not-found"));
    }
    let is_open = known.provider == PROVIDER
        && known.environment == grant.credential.envelope.environment
        && matches!(known.status, Status::PendingSetup | Status::Active);
    Ok(match is_open {
        true => Ok(Open {
            grant,
            version: known.version,
        }),
        false => Err(INVALID),
    })
}

/// What the seller chose last.
async fn last(handler: &Handler<'_>, of: &Of) -> Done<Option<Selection>> {
    let Some(stored) = stored(handler, &of.account, &of.connection).await? else {
        return Ok(Ok(None));
    };
    Ok(Selection::read(&stored).map(Some).ok_or(INVALID))
}

/// The same connection, where the seller still has the choice before them that they were shown.
async fn at_choice(
    handler: &Handler<'_>,
    of: &Of,
    custody: &Custody,
    generation: i64,
) -> Done<Open> {
    let open = match open(handler, of, custody).await? {
        Ok(open) => open,
        Err(why) => return Ok(Err(why)),
    };
    Ok(match last(handler, of).await? {
        Err(why) => Err(why),
        Ok(last) if last.as_ref().map_or(0, |last| last.generation) != generation => Err(CONFLICT),
        Ok(_) => Ok(open),
    })
}

fn told(chosen: &Selection) -> Value {
    let policies = chosen.policies.iter().map(|(kind, policy)| {
        json!({
            "policyType": kind,
            "policyId": policy.id,
            "materialFingerprint": policy.fingerprint,
        })
    });
    let pairs = chosen.locations.iter().map(|pair| {
        json!({
            "storageLocationId": pair.storage,
            "merchantLocationKey": pair.location.id,
            "materialFingerprint": pair.location.fingerprint,
        })
    });
    json!({
        "connectionId": chosen.connection,
        "setupGeneration": chosen.generation,
        "policies": policies.collect::<Vec<_>>(),
        "locationPairs": pairs.collect::<Vec<_>>(),
    })
}

/// `materialFingerprint`: it says whether eBay still has of an item what the seller saw.
fn fingerprint(item: &Value) -> String {
    format!("v1:{}", hex(&Sha256::digest(js::identity(item))))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn instant() -> Result<String, Stop> {
    time::iso(now().timestamp_millis()).ok_or(UNAVAILABLE)
}

impl Sellers {
    fn ebay(&self) -> Result<&Ebay, Stop> {
        self.custody.ebay.as_ref().ok_or(UNAVAILABLE)
    }
}

/// `GET /connections/{id}/setup`
pub async fn shown(of: &Sellers, which: Of) -> Result<Value, Stop> {
    let (custody, asked) = (Arc::clone(&of.custody), which.clone());
    let (grant, chosen, recorded) = within(&of.channels, async move |handler| {
        let grant = match open(handler, &asked, &custody).await? {
            Ok(open) => open.grant,
            Err(why) => return Ok(Err(why)),
        };
        let chosen = match last(handler, &asked).await? {
            Ok(Some(chosen)) => chosen,
            Ok(None) => return Ok(Ok((grant, None, Some(Vec::new())))),
            Err(why) => return Ok(Err(why)),
        };
        let Of {
            account,
            connection,
        } = &asked;
        let recorded = problems(handler, account, connection, chosen.generation).await?;
        Ok(Ok((grant, Some(chosen), recorded)))
    })
    .await?;
    let lists = Lists::read(of.ebay()?, &grant.access_token, LISTING).await?;
    let recorded = recorded.ok_or(Stop::Refused(INVALID))?;
    let (mut problems, mut is_rechecking) = (Vec::new(), false);
    if let Some(chosen) = &chosen {
        let (now, is_over) = current(&recorded, chosen, &lists.known);
        // New listings follow the check, so it has to see for itself that the seller put this right at eBay.
        if is_over {
            let (at, generation) = (instant()?, chosen.generation);
            is_rechecking = within(&of.channels, async move |handler| {
                let Of {
                    account,
                    connection,
                } = &which;
                let asked = check_again(handler, account, connection, generation, &at).await;
                asked.map(Ok)
            })
            .await?;
        }
        // With no check to come, what was recorded still stops listings.
        problems = match is_over && !is_rechecking {
            true => recorded,
            false => now,
        };
    }
    Ok(json!({
        "selection": chosen.as_ref().map(told),
        "lists": lists.told(),
        "problems": problems.iter().map(Problem::stored).collect::<Vec<_>>(),
        "rechecking": is_rechecking,
        "canCreateLocations": grant.credential.allows(PUBLISHING),
    }))
}
/// A location at eBay that is made from a place.
struct Made {
    key: String,
    /// What the place was when it was read.
    revision: i64,
}

/// What a save asked eBay for.
#[derive(Default)]
struct Asked {
    /// By the place.
    made: HashMap<String, Made>,
    /// What to tell of a location that eBay does not list afterwards, by its key. What eBay answered when
    /// it was asked for never counts as made.
    unseen: HashMap<String, &'static str>,
}

/// `usableShipFrom`: eBay takes a warehouse with its postal code and its country alone.
fn usable(from: Option<ShipsFrom>) -> Option<ShipsFrom> {
    let from = from?;
    let (code, country) = (js::trim(&from.postal_code), js::trim(&from.country));
    let is_code = (2..=16).contains(&code.len())
        && code.as_bytes()[0].is_ascii_alphanumeric()
        && code
            .bytes()
            .all(|it| it.is_ascii_alphanumeric() || b" -".contains(&it));
    let is_country = country.len() == 2 && country.bytes().all(|it| it.is_ascii_uppercase());
    (is_code && is_country).then(|| ShipsFrom {
        name: cut(&from.name, 1000),
        postal_code: code.to_owned(),
        country: country.to_owned(),
    })
}

/// The beginning of a text, of at most so many UTF-16 units.
fn cut(text: &str, most: usize) -> String {
    let mut left = most;
    let fits = |it: &char| {
        let rest = left.checked_sub(it.len_utf16());
        left = rest.unwrap_or(0);
        rest.is_some()
    };
    text.chars().take_while(fits).collect()
}

/// `createdLocationKey`: the same place at the same address always has the same one, so a location that was
/// made without our hearing of it is found again.
fn key_of(place: &str, from: &ShipsFrom) -> String {
    let material = json!([place, from.country, from.postal_code]);
    let digest = hex(&Sha256::digest(js::stringify(&material)));
    format!("cs-{}", &digest[..32])
}

/// What eBay is sent for it.
fn location(from: &ShipsFrom) -> Value {
    json!({
        "name": from.name,
        "location": { "address": { "postalCode": from.postal_code, "country": from.country } },
        "locationTypes": ["WAREHOUSE"],
        "merchantLocationStatus": "ENABLED",
    })
}

/// Asks eBay for one location, or to turn it on again, and says what to tell where it is not there after.
async fn ask(
    ebay: &Ebay,
    token: &str,
    (key, from): (&str, Option<&ShipsFrom>),
    until: Instant,
) -> &'static str {
    // Nothing is begun that could not be waited for.
    if Instant::now() >= until {
        return UNCONFIRMED;
    }
    let path = match from {
        Some(_) => format!("{LOCATION}{key}"),
        None => format!("{LOCATION}{key}/enable"),
    };
    let body = from.map(|from| js::stringify(&location(from)));
    // Whatever becomes of this request, no other host may begin it anew.
    room::sends();
    let answer = timeout_at(until, ebay.keep_location(&path, token, body)).await;
    match answer.ok().flatten() {
        Some(403) => NOT_ALLOWED,
        Some(400) if from.is_some() => NO_ADDRESS,
        _ => UNCONFIRMED,
    }
}

/// `createRequested`: makes the locations the seller asked for, once everything else they chose is known to
/// be there. Nothing is saved yet. One whose save fails stays at eBay, and the next save finds it.
async fn make(of: &Sellers, which: &Of, command: &mut Command) -> Result<Asked, Stop> {
    let mut asked = Asked::default();
    if command.pairs.iter().all(|(_, key)| key.is_some()) {
        return Ok(asked);
    }
    let (custody, generation) = (Arc::clone(&of.custody), command.generation);
    let for_whom = which.clone();
    let grant = within(&of.channels, async move |handler| {
        let open = at_choice(handler, &for_whom, &custody, generation).await?;
        Ok(match open {
            Ok(open) if !open.grant.credential.allows(PUBLISHING) => Err(NOT_ALLOWED),
            open => open.map(|open| open.grant),
        })
    })
    .await?;
    let mut wanted: Vec<(String, ShipsFrom)> = Vec::new();
    for (id, key) in &command.pairs {
        let place = place(of, which, id).await?;
        if key.is_some() {
            continue;
        }
        let from = usable(place.from).ok_or(Stop::Refused(NO_ADDRESS))?;
        let made = Made {
            key: key_of(id, &from),
            revision: place.revision,
        };
        wanted.push((made.key.clone(), from));
        asked.made.insert(id.clone(), made);
    }
    let (ebay, token) = (of.ebay()?, &grant.access_token);
    let lists = Lists::read(ebay, token, LISTING).await?;
    policies(&lists, command)?;
    let is_there = |(_, key): &(String, Option<String>)| {
        key.as_ref().is_none_or(|key| lists.location(key).is_some())
    };
    if !command.pairs.iter().all(is_there) {
        return Err(Stop::Refused(INVALID));
    }
    let until = Instant::now() + MAKING;
    for (key, from) in wanted {
        let from = match lists.location(&key) {
            None => Some(&from),
            Some(there) if there["merchantLocationStatus"] == "ENABLED" => continue,
            Some(_) => None,
        };
        let tells = ask(ebay, token, (&key, from), until).await;
        asked.unseen.insert(key, tells);
    }
    for (id, key) in &mut command.pairs {
        if key.is_none() {
            *key = asked.made.get(id).map(|made| made.key.clone());
        }
    }
    Ok(asked)
}

/// Each policy the seller chose, as eBay lists it (`readChosen`).
fn policies(lists: &Lists, command: &Command) -> Result<Vec<(String, Chosen)>, Stop> {
    if !lists.are_whole() {
        return Err(Stop::Refused("incomplete"));
    }
    let found = command.policies.iter().map(|(name, id)| {
        let item = lists.policy(kind(name)?, id)?;
        let fingerprint = fingerprint(item);
        let id = id.clone();
        Some(((*name).to_owned(), Chosen { id, fingerprint }))
    });
    let found: Option<Vec<_>> = found.collect();
    found.ok_or(Stop::Refused(INVALID))
}

/// `requireStorage`: a place of the seller's that is in use. One that cannot be read is none that can be chosen.
async fn place(of: &Sellers, which: &Of, id: &str) -> Result<Place, Stop> {
    let place = of.places.of(&which.account, id).await;
    place.ok().flatten().ok_or(Stop::Refused(INVALID))
}

/// What is kept: everything the seller chose as it is now, and the places it is for.
struct Kept {
    selection: Selection,
    /// As the connection's own event names them.
    bindings: Vec<Value>,
}

async fn compose(
    of: &Sellers,
    which: &Of,
    command: &Command,
    asked: &Asked,
    lists: &Lists,
) -> Result<Kept, Stop> {
    let refused = |why| Err(Stop::Refused(why));
    let policies = policies(lists, command)?;
    let (mut locations, mut bindings) = (Vec::new(), Vec::new());
    let mut bound = HashSet::new();
    for (id, key) in &command.pairs {
        let key = key.as_deref().ok_or(Stop::Refused(INVALID))?;
        let unseen = asked.unseen.get(key).copied();
        let Some(item) = lists.location(key) else {
            return refused(unseen.unwrap_or(INVALID));
        };
        let place = place(of, which, id).await?;
        if let Some(made) = asked.made.get(id) {
            if item["merchantLocationStatus"] != "ENABLED" {
                return refused(unseen.unwrap_or(UNCONFIRMED));
            }
            // The place changed after its location was made from it.
            if made.revision != place.revision {
                return refused(INVALID);
            }
        }
        if bound.insert(id) {
            bindings.push(json!({ "storageLocationId": id, "revision": place.revision }));
        }
        locations.push(Pair {
            storage: id.clone(),
            location: Chosen {
                id: key.to_owned(),
                fingerprint: fingerprint(item),
            },
        });
    }
    let selection = Selection {
        connection: which.connection.clone(),
        generation: command.generation + 1,
        policies,
        locations,
    };
    // A place may have been given the same location twice, once by its key and once by being made.
    Selection::read(&told(&selection)).ok_or(Stop::Refused(INVALID))?;
    Ok(Kept {
        selection,
        bindings,
    })
}
/// `POST /connections/{id}/setup`
pub async fn changed(of: &Sellers, which: Of, by: &By<'_>, sent: &Value) -> Result<Value, Stop> {
    let mut command = Command::read(sent).ok_or(Stop::Refused(INVALID))?;
    let asked = make(of, &which, &mut command).await?;
    let (custody, generation) = (Arc::clone(&of.custody), command.generation);
    let for_whom = which.clone();
    let grant = within(&of.channels, async move |handler| {
        let open = at_choice(handler, &for_whom, &custody, generation).await?;
        Ok(open.map(|open| open.grant))
    })
    .await?;
    let lists = Lists::read(of.ebay()?, &grant.access_token, SAVING).await?;
    let kept = compose(of, &which, &command, &asked, &lists).await?;
    let answer = json!({ "selection": told(&kept.selection), "status": "active" });
    let trace = by.trace.as_ref();
    let saving = Saving {
        is_fixed: find(&kept.selection, &lists.known).is_empty(),
        kept,
        at: instant()?,
        context: Context {
            audit: Audit {
                performed_by_user_id: by.caller.user_id.clone(),
                for_account_id: which.account.clone(),
                tenant_id: by.caller.tenant_id.clone(),
            },
            trace_id: trace.map(|trace| trace.trace_id.clone()),
            span_id: trace.and_then(|trace| trace.span_id.clone()),
            parent_span_id: trace.and_then(|trace| trace.parent_span_id.clone()),
            trace_state: trace.and_then(|trace| trace.trace_state.clone()),
        },
        asker: by.context(&which.account),
        of: which,
    };
    let fence = Fence {
        db: &of.channels,
        marketplace: &of.marketplace,
    };
    let session = fence.open(&saving.of.connection, Expected::Any).await;
    let session = session.map_err(|why| match why {
        Unopened::Pending => Stop::Refused("connection-change-pending"),
        Unopened::Conflict | Unopened::Failed => UNAVAILABLE,
    })?;
    let (custody, wakes) = (Arc::clone(&of.custody), of.channels.wakes().is_some());
    let told = finished(session, CHANNELS, wakes, async move |handler| {
        saving.save(handler, &custody).await
    })
    .await?;
    by.commits.record_ids(CHANNELS, told);
    Ok(answer)
}

struct Saving {
    of: Of,
    kept: Kept,
    /// Nothing of what was chosen stops a listing.
    is_fixed: bool,
    at: String,
    context: Context,
    /// Who asks, as a check is told of them.
    asker: Value,
}

impl Saving {
    /// Keeps the choice and turns the connection on with it. What is told is the connection's own event.
    async fn save(
        &self,
        handler: &mut Handler<'_>,
        custody: &Custody,
    ) -> Done<Option<(String, i64)>> {
        let Of {
            account,
            connection,
        } = &self.of;
        let chosen = &self.kept.selection;
        let before = chosen.generation - 1;
        let open = match at_choice(handler, &self.of, custody, before).await? {
            Ok(open) => open,
            Err(why) => return Ok(Err(why)),
        };
        let selection = told(chosen);
        let (generation, at) = (&chosen.generation, &self.at);
        let kept = handler
            .rows(
                KEEP,
                &[connection, account, generation, &selection, at, &before],
            )
            .await?;
        if kept.len() != 1 {
            return Ok(Err(CONFLICT));
        }
        let selected = [Decided {
            kind: SELECTED,
            payload: selection,
        }];
        let stream = selection_stream(connection);
        handler
            .append_at(&self.context, &stream, before, Some(at), &selected)
            .await?;
        let activated = [Decided {
            kind: ACTIVATED,
            payload: json!({
                "connectionId": connection,
                "credentialReference": open.grant.credential.envelope.row_id,
                "bindings": self.kept.bindings,
            }),
        }];
        let stream = connection_stream(connection);
        handler
            .append(&self.context, &stream, open.version, &activated)
            .await?;
        if self.is_fixed {
            self.tell_fixed(handler).await?;
        }
        // Last, because a check only counts for the connection as this save leaves it.
        if before > 0
            && let Err(why) = self.look_again(handler, custody).await?
        {
            return Ok(Err(why));
        }
        Ok(Ok(handler.told().into_iter().nth(1)))
    }

    /// Clears what the seller was asked to put right (`reportFixed`).
    async fn tell_fixed(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        const REASON: &str = "seller-setup";
        let Of {
            account,
            connection,
        } = &self.of;
        if !policy_readable(handler, &self.at).await? {
            // Its health is read all the same, which gives one that had none its first.
            Health::system_paused(handler, account, connection, &self.at).await?;
            return Ok(());
        }
        let Some(mut health) = Health::open(handler, account, connection, &self.at).await? else {
            return Ok(());
        };
        let known = health.reason(REASON);
        let known = known.filter(|known| known.state != State::Closed);
        let Some(fingerprint) = known.map(|known| known.fingerprint.clone()) else {
            return Ok(());
        };
        let of = json!([
            "ebay-seller-setup-selected",
            connection,
            self.kept.selection.generation
        ]);
        let seen = Seen {
            reason: REASON,
            work: health_digest(&of),
            attempt: 1,
            fingerprint,
            outcome: Outcome::Success,
        };
        health.observe(handler, seen).await?;
        Ok(())
    }

    /// Begins the check of the seller's listings that a new choice needs where they had asked for one
    /// before (`checkNewSetup`). Where eBay can be asked nothing more today none begins.
    async fn look_again(&self, handler: &Handler<'_>, custody: &Custody) -> Done<()> {
        let Of {
            account,
            connection,
        } = &self.of;
        let (credential, standing) = match standing_of(handler, custody, &self.of).await? {
            Ok(standing) => standing,
            Err(why) => return Ok(Err(why)),
        };
        let binding = &standing.scope.binding_id;
        let last = head(handler, &scans(binding), account).await?;
        let fence = standing.fence(&credential, last.map(|last| last.version))?;
        if !may_check_again(handler, account, connection, binding).await? {
            return Ok(Ok(()));
        }
        let of = asking::Of {
            account,
            connection,
            binding,
            fence: &fence,
        };
        let wish = Wish {
            intent: Intent::Scan,
            action: json!({ "intent": "scan" }),
            context: self.asker.clone(),
            has_census: standing.census,
            may_wait: true,
        };
        match asking::check(handler, &of, Some(&wish)).await {
            Ok(_) => Ok(Ok(())),
            Err(checks::Stop::Refused(why)) => Ok(Err(why.as_str())),
            Err(checks::Stop::Failed(error)) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policies_of(ids: [&str; 3]) -> Value {
        let of = KINDS.iter().zip(ids);
        of.map(|(kind, id)| json!({ "policyType": kind.name, "policyId": id }))
            .collect()
    }

    fn command(generation: Value, pairs: Value) -> Value {
        json!({
            "expectedSetupGeneration": generation,
            "policies": policies_of(["f", "p", "r"]),
            "locationPairs": pairs,
        })
    }

    fn at(place: &str, key: Value) -> Value {
        json!({ "storageLocationId": place, "merchantLocationKey": key })
    }

    #[test]
    fn a_choice_names_each_policy_once_and_no_pair_twice() {
        let pairs = json!([
            at("a", json!("x")),
            at("a", Value::Null),
            at("b", json!("x"))
        ]);
        let read = Command::read(&command(json!(1.0), pairs)).unwrap();
        let text = str::to_owned;
        assert_eq!(read.generation, 1);
        let of = [("fulfillment", "f"), ("payment", "p"), ("return", "r")];
        assert_eq!(read.policies, of.map(|(kind, id)| (kind, text(id))));
        let pairs = [("a", Some("x")), ("a", None), ("b", Some("x"))];
        assert_eq!(
            read.pairs,
            pairs.map(|(place, key)| (text(place), key.map(text)))
        );

        let one = || json!([at("a", json!("x"))]);
        let many = |count: usize| {
            let pairs = (0..count).map(|it| at(&it.to_string(), Value::Null));
            Value::Array(pairs.collect())
        };
        for sent in [
            command(json!(0), one()),
            command(json!(MAX_SAFE - 1.0), many(PLACES)),
            command(json!(0), json!([at(&"\u{1f600}".repeat(128), json!(" "))])),
        ] {
            assert!(Command::read(&sent).is_some(), "{sent}");
        }
        let with = |name: &str, value: Value| {
            let mut sent = command(json!(0), one());
            sent[name] = value;
            sent
        };
        let mut twice = policies_of(["f", "p", "r"]);
        twice[1]["policyType"] = "return".into();
        let mut open = policies_of(["f", "p", "r"]);
        open[0]["more"] = true.into();
        for sent in [
            json!([]),
            Value::Null,
            command(json!(-1), one()),
            command(json!(0.5), one()),
            command(json!("0"), one()),
            command(json!(MAX_SAFE), one()),
            command(json!(0), json!([])),
            command(json!(0), many(PLACES + 1)),
            command(json!(0), json!([at("a", json!("x")), at("a", json!("x"))])),
            command(json!(0), json!([at("", json!("x"))])),
            command(json!(0), json!([at("a", json!(""))])),
            command(json!(0), json!([at("a", json!(1))])),
            command(json!(0), json!([at("a\n", Value::Null)])),
            command(json!(0), json!([at(&"a".repeat(257), Value::Null)])),
            command(json!(0), json!([{ "storageLocationId": "a" }])),
            with("more", true.into()),
            with("policies", json!([])),
            with("policies", twice),
            with("policies", open),
            with("policies", policies_of(["f", "", "r"])),
        ] {
            assert_eq!(Command::read(&sent), None, "{sent}");
        }
    }

    fn from(name: &str, code: &str, country: &str) -> Option<ShipsFrom> {
        Some(ShipsFrom {
            name: name.into(),
            postal_code: code.into(),
            country: country.into(),
        })
    }

    #[test]
    fn a_location_is_made_from_a_postal_code_and_a_country() {
        let long = "\u{e9}".repeat(1001);
        let made = usable(from(&long, " 62701-1 \u{feff}", "US ")).unwrap();
        assert_eq!(made.name, "\u{e9}".repeat(1000));
        let shop = ShipsFrom {
            name: "Shop".into(),
            ..made
        };
        assert_eq!(
            js::stringify(&location(&shop)),
            r#"{"name":"Shop","location":{"address":{"postalCode":"62701-1","country":"US"}},"locationTypes":["WAREHOUSE"],"merchantLocationStatus":"ENABLED"}"#,
        );
        assert_eq!(cut("a\u{1f600}b", 2), "a");
        for given in [
            None,
            from("a", "", "US"),
            from("a", "1", "US"),
            from("a", "-1", "US"),
            from("a", "1_2", "US"),
            from("a", &"1".repeat(17), "US"),
            from("a", "12", "us"),
            from("a", "12", "USA"),
            from("a", "\u{e9}1", "US"),
        ] {
            assert_eq!(usable(given), None);
        }
    }

    #[test]
    fn a_place_always_has_the_same_key_at_ebay() {
        let at = |code: &str| key_of("storage-1", &from("any", code, "US").unwrap());
        // printf '["storage-1","US","62701"]' | sha256sum
        assert_eq!(at("62701"), "cs-9eeaf35573a9c59604269fad1c48a601");
        assert_ne!(at("62701"), at("62702"));
    }

    #[test]
    fn what_ebay_says_of_an_item_has_one_fingerprint() {
        // printf '{"a":1,"b":[null,"c"]}' | sha256sum
        let expected = "v1:d25c5a69d0ba8bf484ff8194ab57284048627cc686219f056a65a60b8a4b95e8";
        for item in [r#"{"b":[null,"c"],"a":1}"#, r#"{"a":1.0,"b":[null,"c"]}"#] {
            assert_eq!(fingerprint(&serde_json::from_str(item).unwrap()), expected);
        }
    }
}
