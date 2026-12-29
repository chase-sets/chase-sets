//! What a run does with the connection it holds: it compares each listing with
//! what the channel shows, keeps what differs for the seller, and sends again what
//! the seller chose to have sent.
use super::{
    CHANNELS, Taken, WORKING, acting,
    claim::{Claim, Observation, Outcome, TAIL},
    evidence::{self, Found},
    execute, get, iso, rows,
};
use crate::{
    age::{self, Snapshot},
    generation::{Keeper, Kind, LISTINGS_KEPT, Member, Settlement, retain},
    history::{Counts, Decided, Decision, ENQUEUED, Event, State},
    material::{self, Class, Evidence, Expected, Material, Observed, dropped},
};
use chase_sets_channels_desired_state_runner::postgres::{
    Wanted, enqueue_repush, wanted, wanted_after,
};
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler, append, steps::Steps},
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use tokio_postgres::{Row, types::ToSql};

/// `LISTINGS_PER_PAGE`.
const PAGE: usize = 1_000;
/// The most findings a run goes by, besides one for each sale line its policy lets
/// it read.
const FINDINGS_KEPT: i64 = 5_002;

pub(crate) const LINKS: &str = "SELECT link.channel_listing_id,link.external_listing_id FROM channels_channel_listing_links AS link
     WHERE link.connection_id=$1 AND link.last_desired_state_sequence IS NOT NULL
       AND NOT (link.last_desired_intent='delist' AND link.publish_state='delisted') LIMIT $2";
pub(crate) const NEWEST: &str =
    "SELECT snapshot_id,snapshot_generation,ingested_at,captured_at,captured_at_source
     FROM channel_inventory_snapshots WHERE connection_id=$1 AND surface='live'
     ORDER BY snapshot_generation DESC,snapshot_id COLLATE \"C\" DESC LIMIT 2";
pub(crate) const FENCE: &str = "SELECT 1 FROM channel_reconciliation_state
         WHERE connection_id=$1 AND generation=$2 AND revision=$3 AND state='running' FOR UPDATE";
/// The incumbent's, which writes one, for a list of them.
pub(crate) const FOUND: &str = "INSERT INTO channel_reconciliation_findings
       (connection_id,finding_id,run_generation,kind,channel_listing_id,fingerprint,open,safe_reason,updated_at,revision)
     SELECT $1,found.finding_id,$2,found.kind,found.channel_listing_id,found.fingerprint,true,found.safe_reason,$3,1
     FROM unnest($4::text[],$5::text[],$6::text[],$7::text[],$8::text[])
       AS found(finding_id,kind,channel_listing_id,fingerprint,safe_reason)
     ON CONFLICT (connection_id,finding_id) DO UPDATE SET run_generation=CASE
       WHEN channel_reconciliation_findings.kind=EXCLUDED.kind
        AND channel_reconciliation_findings.channel_listing_id IS NOT DISTINCT FROM EXCLUDED.channel_listing_id
        AND channel_reconciliation_findings.fingerprint=EXCLUDED.fingerprint
        AND channel_reconciliation_findings.open
       THEN channel_reconciliation_findings.run_generation ELSE EXCLUDED.run_generation END,
       kind=EXCLUDED.kind,channel_listing_id=EXCLUDED.channel_listing_id,fingerprint=EXCLUDED.fingerprint,
       open=true,safe_reason=EXCLUDED.safe_reason,updated_at=EXCLUDED.updated_at,
       revision=channel_reconciliation_findings.revision+1
     WHERE channel_reconciliation_findings.run_generation < EXCLUDED.run_generation";
pub(crate) const CLOSE: &str =
    "UPDATE channel_reconciliation_findings SET open=false,updated_at=$3,revision=revision+1
     WHERE connection_id=$1 AND finding_id=ANY($2::text[]) AND open AND run_generation<=$4";
pub(crate) const UNMANAGED: &str = "UPDATE channel_reconciliation_findings SET open=false,updated_at=$3,revision=revision+1
     WHERE connection_id=$1 AND open AND kind='unmapped-channel-state' AND NOT (finding_id=ANY($2::text[]))";
pub(crate) const OPEN: &str = "SELECT
       (SELECT COUNT(*) FROM channel_reconciliation_findings WHERE connection_id=$1 AND open) +
       (SELECT COUNT(*) FROM channel_missed_sale_gaps WHERE connection_id=$1 AND open) AS count";
pub(crate) const FINDINGS: &str =
    "SELECT finding_id,fingerprint,open,kind FROM channel_reconciliation_findings
         WHERE connection_id=$1 AND (open OR finding_id=ANY($3::text[])) ORDER BY finding_id LIMIT $2";
/// What the seller decided of these listings' differences, with the events that say
/// so. A listing nobody answered for has no row.
const DECISIONS: &str = "SELECT listing.id,decision.revision,decision.accepted_observed_fingerprint,
       decision.accepted_expected_material_fingerprint,decision.accepted_at_run_generation,
       decision.repush_requested,decision.last_operation_id,said.stream_version,said.event_type,said.payload
     FROM unnest($2::text[]) AS listing(id)
     LEFT JOIN channel_drift_decisions AS decision
       ON decision.connection_id=$1 AND decision.channel_listing_id=listing.id
     LEFT JOIN LATERAL (SELECT stream_version,event_type,payload FROM event_store_events
       WHERE stream_id=$3::text||listing.id ORDER BY stream_version LIMIT $4) AS said ON true
     WHERE decision.connection_id IS NOT NULL OR said.stream_version IS NOT NULL
     ORDER BY listing.id,said.stream_version";
pub(crate) const DECISION: &str =
    "SELECT revision,accepted_observed_fingerprint,accepted_expected_material_fingerprint,
            accepted_at_run_generation,repush_requested,last_operation_id
     FROM channel_drift_decisions WHERE connection_id=$1 AND channel_listing_id=$2 FOR UPDATE";
pub(crate) const REVISIONS: &str = "SELECT channel_listing_id,revision FROM channel_drift_decisions
     WHERE connection_id=$1 AND channel_listing_id=ANY($2::text[]) ORDER BY channel_listing_id FOR UPDATE";
pub(crate) const ANSWERED: &str = "UPDATE channel_drift_decisions SET revision=revision+1,repush_requested=false,updated_at=$4
       WHERE connection_id=$1 AND channel_listing_id=$2 AND revision=$3 AND repush_requested=true AND last_operation_id=$5";
pub(crate) const COMPARED: &str = "INSERT INTO channel_reconciliation_items
       (connection_id,channel_listing_id,listing_id,run_generation,classification,observed_fingerprint,
        expected_material_fingerprint,repair_operation_id,repair_succeeded_generation,settled,updated_at,revision,
        compared_values)
     SELECT $1,found.channel_listing_id,found.listing_id,$2,found.classification,found.observed_fingerprint,
       found.expected_material_fingerprint,found.repair_operation_id,found.repair_succeeded_generation,found.settled,
       $3,1,found.compared_values
     FROM jsonb_to_recordset($4::jsonb) AS found(channel_listing_id text,listing_id text,classification text,
       observed_fingerprint text,expected_material_fingerprint text,repair_operation_id text,
       repair_succeeded_generation bigint,settled boolean,compared_values jsonb)
     WHERE EXISTS (SELECT 1 FROM channel_reconciliation_state
       WHERE connection_id=$1 AND generation=$2 AND state='running')
     ON CONFLICT (connection_id,channel_listing_id) DO UPDATE SET listing_id=EXCLUDED.listing_id,
       run_generation=CASE
         WHEN channel_reconciliation_items.classification=EXCLUDED.classification
          AND channel_reconciliation_items.observed_fingerprint IS NOT DISTINCT FROM EXCLUDED.observed_fingerprint
          AND channel_reconciliation_items.expected_material_fingerprint=EXCLUDED.expected_material_fingerprint
          AND channel_reconciliation_items.settled=EXCLUDED.settled
         THEN channel_reconciliation_items.run_generation ELSE EXCLUDED.run_generation END,
       classification=EXCLUDED.classification,
       observed_fingerprint=EXCLUDED.observed_fingerprint,
       expected_material_fingerprint=EXCLUDED.expected_material_fingerprint,
       repair_operation_id=EXCLUDED.repair_operation_id,
       repair_succeeded_generation=EXCLUDED.repair_succeeded_generation,settled=EXCLUDED.settled,
       updated_at=EXCLUDED.updated_at,revision=channel_reconciliation_items.revision+1,
       compared_values=EXCLUDED.compared_values
     WHERE channel_reconciliation_items.run_generation < EXCLUDED.run_generation
       AND (channel_reconciliation_items.listing_id,channel_reconciliation_items.classification,
         channel_reconciliation_items.observed_fingerprint,channel_reconciliation_items.expected_material_fingerprint,
         channel_reconciliation_items.repair_operation_id,channel_reconciliation_items.repair_succeeded_generation,
         channel_reconciliation_items.settled,channel_reconciliation_items.compared_values)
       IS DISTINCT FROM (EXCLUDED.listing_id,EXCLUDED.classification,EXCLUDED.observed_fingerprint,
         EXCLUDED.expected_material_fingerprint,EXCLUDED.repair_operation_id,EXCLUDED.repair_succeeded_generation,
         EXCLUDED.settled,EXCLUDED.compared_values)";

/// Each listing Chase Sets wants something of, with what the channel calls it.
type Links = HashMap<String, Option<String>>;
/// Listings in the order of their ids, and whether there are more after them.
type Listings = (Vec<Wanted>, bool);

/// Compares what the connection's channel shows with what Chase Sets wants of it.
/// `counts` holds what was found so far even when the run is cut.
pub(super) async fn run(
    steps: &mut Steps<'_>,
    taken: &Taken,
    counts: &mut Counts,
) -> Result<Outcome, Error> {
    // While nothing may be sent, only what the seller uploaded is compared.
    if taken.held && !taken.compares() {
        return Ok(taken.ended(State::Held, *counts));
    }
    let begun = steps.on(CHANNELS, async |handler: &mut Handler<'_>| {
        begin(handler, taken).await
    });
    let Begun {
        links,
        crowded,
        mut page,
        newest,
        fresh,
    } = begun.await?;
    let mut unreadable = page.is_none();
    let mut whole = !crowded && !unreadable;
    if !whole {
        counts.source_unavailable += 1;
    }
    let mut linked: HashMap<&str, usize> = HashMap::new();
    for identity in links.values().flatten() {
        *linked.entry(identity).or_default() += 1;
    }
    let id = &taken.connection.id;
    let found = match fresh && whole {
        true => {
            let identities = linked.keys().copied().collect();
            evidence::find(steps, id, &identities, &newest).await?
        }
        false => Found::Nothing,
    };
    let unapplied = matches!(found, Found::Unapplied);
    let late = matches!(found, Found::Late);
    let evidence = match found {
        Found::Whole(evidence) => Some(evidence),
        _ => None,
    };
    let material = evidence.as_ref().and_then(Material::new);
    let mut missing = None;
    if let (Some(evidence), Some(material)) = (&evidence, &material)
        && let Some((previous, from)) = &evidence.previous
    {
        if steps.elapsed() < WORKING {
            missing = Missing::find(steps, taken, evidence, material, (previous, *from)).await?;
        }
        if missing.is_none() {
            counts.source_unavailable += 1;
        }
    }

    let prior = taken.claim.run.drift.as_ref();
    let members = prior.into_iter().flat_map(|prior| &prior.members);
    let mut comparing = Comparing {
        taken,
        links: &links,
        linked,
        newest: newest.iter().map(|export| export.id.as_str()).collect(),
        material: material.as_ref(),
        missing,
        prior: members.map(|m| (m.identity.as_str(), m)).collect(),
        keeper: Keeper::new(prior, LISTINGS_KEPT),
        members: Vec::new(),
        shown: HashSet::new(),
    };
    while let Some((listings, more)) = page {
        comparing.page(steps, &listings, counts).await?;
        let Some(last) = listings.last().filter(|_| more) else {
            break;
        };
        if steps.elapsed() >= WORKING {
            counts.source_unavailable += 1;
            whole = false;
            break;
        }
        let after = Some(last.channel_listing());
        let next = steps.on(CHANNELS, async |handler: &mut Handler<'_>| {
            wanted_after(handler, id, after, PAGE).await
        });
        page = next.await?;
        if page.is_none() {
            counts.source_unavailable += 1;
            (whole, unreadable) = (false, true);
        }
    }
    if !taken.compares() {
        return Ok(taken.ended(State::BoundedUnknown, *counts));
    }
    let usable = fresh && !unreadable && (crowded || material.is_some() || unapplied);
    let usable = (!late).then_some(usable);
    comparing.conclude(steps, whole, usable, counts).await
}

/// What a run begins with.
struct Begun {
    links: Links,
    /// There are more than the policy lets a run compare.
    crowded: bool,
    /// The first listings. None when one of them cannot be read.
    page: Option<Listings>,
    /// The seller's newest Live exports, and whether they can be compared with.
    newest: Vec<Snapshot>,
    fresh: bool,
}

async fn begin(handler: &mut Handler<'_>, taken: &Taken) -> Result<Begun, Error> {
    let (id, policy) = (&taken.connection.id, &taken.policy);
    let found = rows(handler, LINKS, &[id, &(policy.listings + 1)]).await?;
    let link = |row: &Row| Ok((get(row, 0)?, get(row, 1)?));
    let links = found.iter().map(link).collect::<Result<_, Error>>()?;
    let crowded = found.len() as i64 > policy.listings;
    let page = match crowded {
        true => Some((Vec::new(), false)),
        false => wanted_after(handler, id, None, PAGE).await?,
    };
    let mut begun = Begun {
        links,
        crowded,
        page,
        newest: Vec::new(),
        fresh: false,
    };
    if !taken.compares() {
        return Ok(begun);
    }
    for row in &rows(handler, NEWEST, &[id]).await? {
        let (ingested, captured): (DateTime<Utc>, DateTime<Utc>) = (get(row, 2)?, get(row, 3)?);
        begun.newest.push(Snapshot {
            id: get(row, 0)?,
            generation: get(row, 1)?,
            ingested: ingested.timestamp_millis(),
            captured: captured.timestamp_millis(),
            source: get(row, 4)?,
        });
    }
    let now = taken.claim.at.timestamp_millis();
    let refused = age::refused(&begun.newest, now, policy.snapshot_max_age_ms);
    begun.fresh = refused.is_none();
    fence(handler, taken).await?;
    let id = age::FINDING.to_owned();
    match refused {
        None => close(handler, taken, &[id]).await?,
        Some(reason) => {
            let fingerprint = age::fingerprint(reason, &begun.newest).ok_or(Error::Handler)?;
            let finding = Finding {
                id,
                kind: "stale-snapshot",
                listing: None,
                fingerprint,
                reason,
            };
            Finding::write(&[finding], handler, taken).await?;
        }
    }
    Ok(begun)
}

/// What the newest export has less of than the one before it, which nothing
/// recorded accounts for, and when the two were captured.
struct Missing<'e> {
    of: HashMap<&'e str, i64>,
    from: String,
    to: String,
}

impl<'e> Missing<'e> {
    /// None when that cannot be told. A listing that is accounted for again has no
    /// open finding any more.
    async fn find(
        steps: &mut Steps<'_>,
        taken: &Taken,
        evidence: &'e Evidence,
        material: &Material<'_>,
        (previous, from): (&'e [material::Row], i64),
    ) -> Result<Option<Self>, Error> {
        let to = evidence.captured;
        let mut of = dropped(previous, &evidence.rows, &HashMap::new());
        if of.as_ref().is_none_or(|of| !of.is_empty()) {
            let most = taken.policy.sale_lines;
            let sold = evidence::sold(steps, &taken.connection, (from, to), most).await?;
            of = sold.and_then(|sold| dropped(previous, &evidence.rows, &sold));
        }
        let Some(mut of) = of else {
            return Ok(None);
        };
        of.retain(|identity, _| !material.changed_since(identity, from));
        let before: HashSet<&str> = previous.iter().map(|row| row.identity.as_str()).collect();
        let told = material.items.iter().filter(|(_, item)| item.is_some());
        let told = told.map(|(identity, _)| *identity);
        let accounted: Vec<String> = told
            .filter(|identity| before.contains(identity) && !of.contains_key(identity))
            .map(pair)
            .collect();
        if !accounted.is_empty() {
            let closed = steps.on(CHANNELS, async |handler: &mut Handler<'_>| {
                fence(handler, taken).await?;
                close(handler, taken, &accounted).await
            });
            closed.await?;
        }
        let at = |ms| iso(DateTime::from_timestamp_millis(ms).ok_or(Error::State)?);
        let (from, to) = (at(from)?, at(to)?);
        Ok(Some(Self { of, from, to }))
    }
}

/// Something a run found that is not the difference of a listing it compared.
struct Finding {
    id: String,
    kind: &'static str,
    listing: Option<String>,
    fingerprint: String,
    reason: &'static str,
}

impl Finding {
    /// `writeFinding` of each. No two of them have one id.
    async fn write(findings: &[Self], handler: &Handler<'_>, taken: &Taken) -> Result<(), Error> {
        if findings.is_empty() {
            return Ok(());
        }
        let Claim { run, at, .. } = &taken.claim;
        let list = |of: fn(&Self) -> Option<&str>| findings.iter().map(of).collect::<Vec<_>>();
        let found: &[&(dyn ToSql + Sync)] = &[
            &taken.connection.id,
            &run.generation,
            at,
            &list(|found| Some(&found.id)),
            &list(|found| Some(found.kind)),
            &list(|found| found.listing.as_deref()),
            &list(|found| Some(&found.fingerprint)),
            &list(|found| Some(found.reason)),
        ];
        execute(handler, FOUND, found).await.map(drop)
    }
}

/// `closeFindings`.
async fn close(handler: &Handler<'_>, taken: &Taken, findings: &[String]) -> Result<(), Error> {
    if findings.is_empty() {
        return Ok(());
    }
    let Claim { run, at, .. } = &taken.claim;
    let closed: &[&(dyn ToSql + Sync)] = &[&taken.connection.id, &findings, at, &run.generation];
    execute(handler, CLOSE, closed).await.map(drop)
}

/// `withRunFence`: a run writes nothing once another one holds its connection.
async fn fence(handler: &Handler<'_>, taken: &Taken) -> Result<(), Error> {
    let Claim { run, revision, .. } = &taken.claim;
    let held: &[&(dyn ToSql + Sync)] = &[&taken.connection.id, &run.generation, revision];
    match rows(handler, FENCE, held).await?.len() {
        1 => Ok(()),
        _ => Err(Error::Database),
    }
}

/// The finding of what is missing of a listing on the channel.
fn pair(identity: &str) -> String {
    format!("pair-{}", sha256(identity))
}

/// The finding of a listing on the channel that no listing here is linked to.
fn state(identity: &str) -> String {
    format!("state-{}", sha256(identity))
}

/// `decisionStreamId`, but for the listing it ends with.
fn answers(connection: &str) -> String {
    format!("channels.channel-drift-decision-{connection}-")
}

/// A run, as far as it has compared.
struct Comparing<'r> {
    taken: &'r Taken,
    links: &'r Links,
    /// How many listings are linked to each identity.
    linked: HashMap<&'r str, usize>,
    /// The newest exports.
    newest: Vec<&'r str>,
    /// None when nothing the seller uploaded can be compared with.
    material: Option<&'r Material<'r>>,
    /// None without an earlier export, or when nothing can be told of it.
    missing: Option<Missing<'r>>,
    /// The differences there were.
    prior: HashMap<&'r str, &'r Member>,
    keeper: Keeper<'r>,
    /// The differences there are.
    members: Vec<Member>,
    /// The identities of the listings whose values could be told.
    shown: HashSet<String>,
}

/// What there is to write of a page of listings.
#[derive(Default)]
struct Page<'w> {
    items: Vec<Value>,
    /// The revision of the seller's decision each of them was compared under.
    revisions: HashMap<&'w str, i64>,
    accounted: Vec<String>,
    gaps: Vec<Finding>,
}

/// What the newest export shows of listings a run did not compare.
struct Leftover {
    /// The values of every listing Chase Sets put on the channel could be told.
    readable: bool,
    /// The findings of all that Chase Sets has anything to do with, of those that are
    /// as they should be, and of those that no listing is linked to.
    managed: Vec<String>,
    agreed: Vec<String>,
    unlinked: Vec<Finding>,
}

impl Comparing<'_> {
    /// `compareListings`.
    async fn page(
        &mut self,
        steps: &mut Steps<'_>,
        listings: &[Wanted],
        counts: &mut Counts,
    ) -> Result<(), Error> {
        let (taken, unanswered) = (self.taken, Decided::default());
        let ids: Vec<&str> = listings.iter().map(Wanted::channel_listing).collect();
        let decided = steps.on(CHANNELS, async |handler: &mut Handler<'_>| {
            decisions(handler, &taken.connection.id, &ids).await
        });
        let decided = decided.await?;
        let mut page = Page::default();
        for wanted in listings {
            let id = wanted.channel_listing();
            let decided = decided.get(id).unwrap_or(&unanswered);
            let class = self.compare(wanted, decided, &mut page, counts);
            let decision = &decided.decision;
            // What this pass has no time to send stays asked for.
            if class == Class::ForeignEdit
                && decision.repush
                && let Some(choice) = &decision.operation
                && steps.elapsed() < WORKING
            {
                let sent = steps.on(CHANNELS, async |handler: &mut Handler<'_>| {
                    send_again(handler, taken, id, decision, choice).await
                });
                if sent.await? {
                    counts.repairs_enqueued += 1;
                    page.revisions.insert(id, decision.revision + 1);
                }
            }
        }
        if page.items.is_empty() && page.accounted.is_empty() && page.gaps.is_empty() {
            return Ok(());
        }
        let written = steps.on(CHANNELS, async |handler: &mut Handler<'_>| {
            page.write(handler, taken).await
        });
        written.await
    }

    /// Compares one listing.
    fn compare<'w>(
        &mut self,
        wanted: &'w Wanted,
        decided: &Decided,
        page: &mut Page<'w>,
        counts: &mut Counts,
    ) -> Class {
        let (id, external) = (wanted.channel_listing(), wanted.external());
        let decision = &decided.decision;
        let expected = Expected {
            id,
            external,
            offer: wanted.offer(),
            currency: wanted.currency(),
            price: wanted.price(),
            quantity: wanted.quantity(),
            fingerprint: wanted.hash(),
        };
        // A link that appeared or moved since the run began is not in what it read, and
        // of two linked to one identity nobody knows whose values it has.
        let same = self.links.get(id).map(Option::as_deref) == Some(external);
        let alone = external.and_then(|external| self.linked.get(external)) == Some(&1);
        let material = self.material.filter(|_| same && alone);
        let shown = material.and_then(|material| material.of(&expected));
        let accepted = shown.is_some_and(|shown| {
            decision.observed.as_ref() == Some(&shown.fingerprint)
                && decision.expected.as_deref() == Some(wanted.hash())
        });
        let class = material.map_or(Class::SourceUnavailable, |material| {
            material.compare(&expected, shown, accepted)
        });
        if let (Some(external), Some(_)) = (external, shown) {
            self.shown.insert(external.to_owned());
            match self.gap(external, id, accepted) {
                Some(Some(gap)) => {
                    counts.missed_sale_gaps += 1;
                    page.gaps.push(gap);
                }
                Some(None) => page.accounted.push(pair(external)),
                None => {}
            }
        }
        let identity = format!("listing:{id}");
        let prior = self.prior.get(identity.as_str());
        let kept = match class {
            Class::ForeignEdit => self.keeper.keeps(&identity),
            Class::InSync => prior.is_some(),
            Class::SourceUnavailable => false,
        };
        if kept {
            let answered = prior.map_or(decision.revision, |prior| prior.decision_revision);
            self.members.push(Member {
                identity,
                kind: Kind::ForeignEdit,
                expected_fingerprint: Some(wanted.hash().to_owned()),
                observed_fingerprint: shown.map(|shown| shown.fingerprint.clone()),
                settlement: match class {
                    Class::ForeignEdit => Settlement::Open,
                    _ if accepted => Settlement::Accepted,
                    _ => Settlement::Recovered,
                },
                decision_revision: decision.revision,
                recovery_requested: decision.repush || decided.requested > answered,
            });
        }
        counts.listings_reconciled += 1;
        *match class {
            Class::InSync => &mut counts.in_sync,
            Class::ForeignEdit => &mut counts.foreign_edit,
            Class::SourceUnavailable => &mut counts.source_unavailable,
        } += 1;
        if class != Class::SourceUnavailable {
            page.items.push(item(wanted, shown, class));
            page.revisions.insert(id, decision.revision);
        }
        class
    }

    /// The finding that some of a listing is missing, unless the seller keeps what the
    /// channel shows. None when that is not known, and none in it when nothing is.
    fn gap(&self, identity: &str, listing: &str, accepted: bool) -> Option<Option<Finding>> {
        let Missing { of, from, to } = self.missing.as_ref()?;
        let missing = of.get(identity).filter(|_| !accepted);
        Some(missing.map(|missing| {
            let basis = json!([self.newest, from, to, identity, missing]);
            Finding {
                id: pair(identity),
                kind: "persistent-sale-gap",
                listing: Some(listing.to_owned()),
                fingerprint: sha256(&js::stringify(&basis)),
                reason: "snapshot-quantity-drop-unaccounted",
            }
        }))
    }

    /// Ends a run that compared all it could. `whole` says that it came to every
    /// listing, and `usable` that nothing is wrong with what the seller uploaded. None
    /// is a run that could not tell, and the connection's health hears nothing of it.
    async fn conclude(
        self,
        steps: &mut Steps<'_>,
        whole: bool,
        usable: Option<bool>,
        counts: &mut Counts,
    ) -> Result<Outcome, Error> {
        let taken = self.taken;
        let left = self
            .material
            .map(|material| self.leftover(material, counts));
        let comparable = left.as_ref().is_some_and(|left| left.readable)
            && whole
            && counts.source_unavailable == 0;
        let most = FINDINGS_KEPT + taken.policy.sale_lines;
        let finding = |identity: &&str| identity.strip_prefix("finding:").map(str::to_owned);
        let known: Vec<String> = self.prior.keys().filter_map(finding).collect();
        let found = steps.on(CHANNELS, async |handler: &mut Handler<'_>| {
            findings(handler, taken, left.as_ref(), &known, most).await
        });
        let (open, found) = found.await?;
        let fits = found.len() as i64 <= most;
        if !fits {
            counts.source_unavailable += 1;
        }
        let differ = counts.foreign_edit + counts.structural > 0 || open > 0;
        let settled = comparable && fits && !differ;
        let members = self.differences(found, comparable, whole);
        let standing = &taken.standing;
        // What can be compared with again closes the failure there was, whatever that
        // was about.
        let closed = standing.drift.clone().filter(|_| usable == Some(true));
        let own = || sha256(&format!("live-evidence:{}", taken.connection.id));
        Ok(Outcome {
            state: match (taken.held, comparable) {
                (true, _) => State::Held,
                (false, true) => State::Completed,
                (false, false) => State::BoundedUnknown,
            },
            counts: *counts,
            drift: retain(taken.claim.run.drift.as_ref(), &members, settled)?,
            listing_only: true,
            health: usable.map(|usable| Observation {
                policy: standing.policy_revision.clone(),
                evaluation: standing.evaluation_generation,
                fingerprint: closed.unwrap_or_else(own),
                usable,
            }),
        })
    }

    fn leftover(&self, material: &Material<'_>, counts: &mut Counts) -> Leftover {
        let applied: HashSet<&str> = material.applied.values().copied().collect();
        let managed = self.linked.keys().copied().chain(applied.iter().copied());
        let mut left = Leftover {
            readable: true,
            managed: managed.map(state).collect(),
            agreed: Vec::new(),
            unlinked: Vec::new(),
        };
        for (identity, item) in &material.items {
            if self.linked.contains_key(identity) {
                left.readable &= item.is_some();
                if self.shown.contains(*identity) {
                    left.agreed.push(state(identity));
                }
                continue;
            }
            // One that Chase Sets never put there is the seller's own.
            if !applied.contains(identity) {
                continue;
            }
            counts.listings_reconciled += 1;
            match item {
                None => {
                    left.readable = false;
                    counts.source_unavailable += 1;
                }
                Some(item) if item.quantity == 0 => left.agreed.push(state(identity)),
                Some(item) => {
                    counts.structural += 1;
                    left.unlinked.push(Finding {
                        id: state(identity),
                        kind: "unmapped-channel-state",
                        listing: None,
                        fingerprint: item.fingerprint.clone(),
                        reason: "channel-state-link-not-found",
                    });
                }
            }
        }
        left
    }

    /// The differences there are, and those there were that this run did not come to.
    fn differences(self, found: Vec<Member>, comparable: bool, whole: bool) -> Vec<Member> {
        let mut members = self.members;
        members.extend(found);
        members.push(Member::plain(
            "source:state".into(),
            Kind::SourceUnavailable,
            None,
            !comparable,
        ));
        let seen: HashSet<&str> = members.iter().map(|m| m.identity.as_str()).collect();
        let mut others = Vec::new();
        for (identity, member) in self.prior {
            if member.kind == Kind::SourceUnavailable || seen.contains(identity) {
                continue;
            }
            // Nothing is left to settle of a listing Chase Sets wants nothing of any more.
            let listing = identity.strip_prefix("listing:").filter(|_| whole);
            let over = listing.is_some_and(|listing| !self.links.contains_key(listing));
            others.push(Member {
                settlement: match over {
                    true => Settlement::Recovered,
                    false => member.settlement,
                },
                ..member.clone()
            });
        }
        members.extend(others);
        members
    }
}

/// Writes what is left over, and reads how many findings are open and each that is
/// or that is `known`, up to one more than `most`.
async fn findings(
    handler: &Handler<'_>,
    taken: &Taken,
    left: Option<&Leftover>,
    known: &[String],
    most: i64,
) -> Result<(i64, Vec<Member>), Error> {
    let id = &taken.connection.id;
    fence(handler, taken).await?;
    if let Some(left) = left {
        Finding::write(&left.unlinked, handler, taken).await?;
        close(handler, taken, &left.agreed).await?;
        execute(handler, UNMANAGED, &[id, &left.managed, &taken.claim.at]).await?;
    }
    let open = rows(handler, OPEN, &[id]).await?;
    let open = get(open.first().ok_or(Error::State)?, 0)?;
    let found = rows(handler, FINDINGS, &[id, &(most + 1), &known]).await?;
    let member = |row: &Row| {
        let identity = format!("finding:{}", get::<&str>(row, 0)?);
        let fingerprint = Some(get(row, 1)?);
        Ok(Member::plain(
            identity,
            Kind::Structural,
            fingerprint,
            get(row, 2)?,
        ))
    };
    let found = found.iter().map(member).collect::<Result<_, Error>>()?;
    Ok((open, found))
}

/// What a run keeps of a listing it compared.
fn item(wanted: &Wanted, shown: Option<&Observed>, class: Class) -> Value {
    let edited = class == Class::ForeignEdit;
    let values = |price: i64, quantity: i64| json!({ "amountMinor": price, "currency": "USD", "quantity": quantity });
    let compared = shown.filter(|_| edited).map(|shown| {
        json!({
            "observed": values(shown.price, shown.quantity),
            "expected": values(wanted.price(), wanted.quantity()),
        })
    });
    json!({
        "channel_listing_id": wanted.channel_listing(),
        "listing_id": wanted.listing(),
        "classification": if edited { "foreign-edit" } else { "in-sync" },
        "observed_fingerprint": shown.map(|shown| &shown.fingerprint),
        "expected_material_fingerprint": wanted.hash(),
        "repair_operation_id": null,
        "repair_succeeded_generation": null,
        "settled": !edited,
        "compared_values": compared,
    })
}

impl Page<'_> {
    async fn write(&self, handler: &Handler<'_>, taken: &Taken) -> Result<(), Error> {
        let (id, Claim { run, at, .. }) = (&taken.connection.id, &taken.claim);
        fence(handler, taken).await?;
        let listings: Vec<&str> = self.revisions.keys().copied().collect();
        let mut now: HashMap<String, i64> = HashMap::with_capacity(listings.len());
        for row in &rows(handler, REVISIONS, &[id, &listings]).await? {
            now.insert(get(row, 0)?, get(row, 1)?);
        }
        // `assertDecisionRevisions`: the seller answered for none of them meanwhile.
        for (listing, revision) in &self.revisions {
            if now.get(*listing).unwrap_or(&0) != revision {
                return Err(Error::Database);
            }
        }
        close(handler, taken, &self.accounted).await?;
        Finding::write(&self.gaps, handler, taken).await?;
        if !self.items.is_empty() {
            let items = json!(self.items);
            execute(handler, COMPARED, &[id, &run.generation, at, &items]).await?;
        }
        Ok(())
    }
}

/// `loadDecisionHistories`: what the seller decided of each of these listings. One
/// nobody answered for is not in it.
async fn decisions(
    handler: &Handler<'_>,
    connection: &str,
    listings: &[&str],
) -> Result<HashMap<String, Decided>, Error> {
    let asked: &[&(dyn ToSql + Sync)] =
        &[&connection, &listings, &answers(connection), &(TAIL + 1)];
    let mut said: HashMap<String, (Decision, Vec<Event>)> = HashMap::new();
    for row in &rows(handler, DECISIONS, asked).await? {
        let listing: String = get(row, 0)?;
        let now = decision(row, 1)?;
        let (_, events) = said.entry(listing).or_insert((now, Vec::new()));
        if let Some(version) = get(row, 7)? {
            events.push(Event {
                version,
                kind: get(row, 8)?,
                payload: get(row, 9)?,
            });
        }
    }
    let mut decided = HashMap::with_capacity(said.len());
    for (listing, (now, events)) in said {
        let history = Decided::of(connection, &listing, &events)?;
        // `assertDecisionProjection`.
        if events.len() as i64 > TAIL || history.decision != now {
            return Err(Error::Handler);
        }
        decided.insert(listing, history);
    }
    Ok(decided)
}

/// The decision in a row from this column on. Where there is none, its revision
/// is 0.
fn decision(row: &Row, from: usize) -> Result<Decision, Error> {
    Ok(Decision {
        revision: get::<Option<i64>>(row, from)?.unwrap_or_default(),
        observed: get(row, from + 1)?,
        expected: get(row, from + 2)?,
        found_by: get(row, from + 3)?,
        repush: get::<Option<bool>>(row, from + 4)?.unwrap_or_default(),
        operation: get(row, from + 5)?,
    })
}

/// `enqueueDecisionRepush`: sends what Chase Sets wants of a listing once more, as
/// the seller chose. False while something else is still to be sent there.
async fn send_again(
    handler: &mut Handler<'_>,
    taken: &Taken,
    listing: &str,
    compared: &Decision,
    choice: &str,
) -> Result<bool, Error> {
    let (id, revision) = (&taken.connection.id, compared.revision);
    fence(handler, taken).await?;
    let now = rows(handler, DECISION, &[id, &listing]).await?;
    let now = now.first().map(|row| decision(row, 0)).transpose()?;
    if now.as_ref() != Some(compared) {
        return Err(Error::Database);
    }
    let wanted = wanted(handler, id, listing).await?.ok_or(Error::Handler)?;
    if !enqueue_repush(handler, &wanted, choice).await? {
        return Ok(false);
    }
    let answered: &[&(dyn ToSql + Sync)] = &[id, &listing, &revision, &taken.claim.at, &choice];
    if execute(handler, ANSWERED, answered).await? != 1 {
        return Err(Error::Database);
    }
    let enqueued = append::Decided {
        kind: ENQUEUED,
        payload: json!({
            "connectionId": id, "channelListingId": listing, "operationId": choice,
            "expectedDecisionRevision": revision,
        }),
    };
    let (context, stream) = (acting(&taken.connection.account), answers(id) + listing);
    handler
        .append(&context, &stream, revision, &[enqueued])
        .await?;
    Ok(true)
}
