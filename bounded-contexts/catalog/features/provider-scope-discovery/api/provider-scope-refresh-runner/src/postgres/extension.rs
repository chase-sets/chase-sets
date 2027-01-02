//! The set names that an operator saw at TCGplayer, as their browser extension sends them: kept and
//! matched like what a provider lists, all in the transaction of whoever calls
//! (`recordExtensionScopeObservations`). Nothing here asks the provider.
use super::{
    Pass,
    keeping::{By, Proposer, map, matched, store},
};
use crate::{
    ProviderScope,
    cadence::{CADENCES, RECONCILE},
    matching::Codes,
    observation::{Observation, Target},
    profile,
    scope::UNQUALIFIED,
};
use chase_sets_projection_runner::postgres::{Error, Handler, append::now};
use serde_json::json;
use tokio_postgres::types::ToSql;

const PROVIDER: &str = "tcgplayer";
const QUERY: &str = "set-names";
/// How many sets one statement keeps, and how many mappings one append proposes.
const PART: usize = 250;

/// An ingestion unit, and the key of its active profile.
type Unit = (&'static str, &'static str);

/// The product lines whose sets are kept, by TCGplayer's number: the unit of their single cards, and that
/// of their sealed products where the extension looks at those too.
pub const LINES: [(i32, Unit, Option<Unit>); 5] = [
    (
        1,
        (
            "tcgplayer:mtg:single-card:source-observation-import",
            "mtg-single-card-product-sku",
        ),
        Some((
            "tcgplayer:mtg:sealed-product:source-observation-import",
            "mtg-sealed-product-sku",
        )),
    ),
    (
        2,
        (
            "tcgplayer:yugioh:single-card:source-observation-import",
            "yugioh-single-card-product-sku",
        ),
        None,
    ),
    (
        3,
        (
            "tcgplayer:pokemon:single-card:source-observation-import",
            "pokemon-single-card-product-sku",
        ),
        Some((
            "tcgplayer:pokemon:sealed-product:source-observation-import",
            "pokemon-sealed-product-sku",
        )),
    ),
    (
        68,
        (
            "tcgplayer:one-piece:single-card:source-observation-import",
            "one-piece-single-card-product-sku",
        ),
        None,
    ),
    (
        71,
        (
            "tcgplayer:lorcana:single-card:source-observation-import",
            "lorcana-single-card-product-sku",
        ),
        Some((
            "tcgplayer:lorcana:sealed-product:source-observation-import",
            "lorcana-sealed-product-sku",
        )),
    ),
];

/// `recordProviderRefreshRun` of a run that took no turn.
pub(super) const RAN: &str = "UPDATE catalog_provider_refresh_schedule
     SET last_run_completed_at = $2::text::timestamptz,
         last_run_status = $3,
         last_run_observation_count = $4,
         last_run_error = $5,
         last_run_triggered_by = $6,
         updated_at = now()
     WHERE provider_key = $1";

/// A set as TCGplayer lists it. Its texts are as they came.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetName {
    pub id: i64,
    pub name: String,
    /// By which TCGplayer's own search finds it.
    pub clean_name: String,
    pub url_name: String,
    pub abbreviation: Option<String>,
    pub released: Option<String>,
    pub is_supplemental: bool,
}

/// The operator's grant that the extension called with, and who made it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sender {
    pub grant: String,
    pub user: String,
    pub membership: String,
}

impl Sender {
    fn actor(&self) -> String {
        format!("operator-extension-grant:{}", self.grant)
    }
}

/// How many options were kept, how many of those nobody had seen before, and how many mappings were proposed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Kept {
    pub observed: usize,
    pub new: usize,
    pub proposed: usize,
}

/// Keeps the active `sets` of a product line, each once for every unit of it. A set that is missing stays as
/// it was. An error leaves nothing of it once the caller's transaction is rolled back.
pub async fn record(
    handler: &mut Handler<'_>,
    line: i32,
    sets: &[SetName],
    sender: &Sender,
) -> Result<Kept, Error> {
    reconcile(handler).await?;
    let actor = sender.actor();
    let pass = Pass {
        scan: handler.mint("job").await?,
        began: now()?,
        by: actor.clone(),
        context: None,
    };
    let by = Proposer {
        actor: &actor,
        by: By::User(&sender.user),
    };
    let mut kept = Kept::default();
    for target in targets(line).ok_or(Error::State)? {
        let mut matcher = None;
        let mut candidates = Vec::new();
        let seen = sets.iter().map(|set| observed(&target, line, set, sender));
        let seen: Vec<_> = seen.collect();
        let mut codes = Codes::default();
        codes.add(&target, &seen);
        for seen in seen.chunks(PART) {
            let changed = store(handler, &pass, seen).await?;
            kept.observed += seen.len();
            kept.new += changed.values().filter(|is_new| **is_new).count();
            let changed: Vec<_> = seen
                .iter()
                .filter(|one| changed.contains_key(&one.external_id))
                .collect();
            candidates.extend(
                matched(
                    handler,
                    &pass.scan,
                    &target,
                    (&mut matcher, &codes),
                    &changed,
                )
                .await?,
            );
        }
        for part in candidates.chunks(PART) {
            kept.proposed += map(handler, part, &by).await?;
        }
    }
    ran(handler, "succeeded", kept.observed, None, &actor).await?;
    Ok(kept)
}

/// Says on the provider's schedule that what the extension sent could not be kept.
pub async fn record_failure(handler: &Handler<'_>, sender: &Sender) -> Result<(), Error> {
    reconcile(handler).await?;
    let why = Some("scope-observations-unavailable");
    ran(handler, "failed", 0, why, &sender.actor()).await
}

/// `reconcileProviderRefreshSchedules` of this provider alone.
async fn reconcile(handler: &Handler<'_>) -> Result<(), Error> {
    let own = CADENCES.iter().find(|(provider, ..)| *provider == PROVIDER);
    let (_, is_scheduled, spends_credits, hours) = *own.ok_or(Error::State)?;
    let (is_scheduled, spends_credits) = ([is_scheduled], [spends_credits]);
    let every = [hours * 60 * 60 * 1_000];
    let binds: [&(dyn ToSql + Sync); 4] = [
        &[PROVIDER].as_slice(),
        &is_scheduled.as_slice(),
        &spends_credits.as_slice(),
        &every.as_slice(),
    ];
    handler.run(RECONCILE, &binds).await.map(drop)
}

async fn ran(
    handler: &Handler<'_>,
    status: &str,
    observed: usize,
    why: Option<&str>,
    actor: &str,
) -> Result<(), Error> {
    let observed = i32::try_from(observed).map_err(|_| Error::State)?;
    let completed = now()?;
    let binds: [&(dyn ToSql + Sync); 6] = [&PROVIDER, &completed, &status, &observed, &why, &actor];
    handler.run(RAN, &binds).await.map(drop)
}

/// `extensionSetNameTarget` of each unit of a line.
fn targets(line: i32) -> Option<Vec<Target>> {
    let (_, cards, sealed) = LINES.iter().find(|(number, ..)| *number == line)?;
    let of = |(unit, profile): &Unit| {
        Some(Target {
            provider_key: PROVIDER.to_owned(),
            profile_key: (*profile).to_owned(),
            unit_key: (*unit).to_owned(),
            domain: profile::domain(unit).ok()??,
            query_kind: QUERY.to_owned(),
            scope: ProviderScope::SetName,
            parent_scope: Some(ProviderScope::ProductLine),
            language_code: UNQUALIFIED,
        })
    };
    std::iter::once(cards).chain(sealed).map(of).collect()
}

fn observed(target: &Target, line: i32, set: &SetName, sender: &Sender) -> Observation {
    let parent = line.to_string();
    let metadata = json!({
        "productLineId": parent,
        "setNameId": set.id.to_string(),
        "categoryId": parent,
        "cleanSetName": set.clean_name,
        "urlName": set.url_name,
        "abbreviation": set.abbreviation,
        "releaseDate": set.released,
        "isSupplemental": set.is_supplemental.to_string(),
        "active": "true",
        "grantId": sender.grant,
        "creatorUserId": sender.user,
        "creatorMembershipId": sender.membership,
    });
    Observation::exactly(target, (&set.clean_name, &set.name), &parent, metadata)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scope::{Domain, Kind};

    fn sender() -> Sender {
        Sender {
            grant: "g".into(),
            user: "u".into(),
            membership: "m".into(),
        }
    }

    #[test]
    fn a_line_is_kept_for_each_of_its_units() {
        for (line, (cards, _), sealed) in LINES {
            let targets = targets(line).unwrap();
            let units: Vec<_> = targets.iter().map(|one| one.unit_key.as_str()).collect();
            let expected = std::iter::once(cards).chain(sealed.map(|(unit, _)| unit));
            assert_eq!(units, expected.collect::<Vec<_>>());
            assert!(targets.iter().all(|one| one.domain == targets[0].domain));
        }
        assert_eq!(targets(1).unwrap()[0].domain, Domain::Magic);
        assert_eq!(targets(82), None);
    }

    #[test]
    fn a_sets_texts_stay_as_they_came() {
        let set = SetName {
            id: 7,
            name: " Name\u{200b} ".into(),
            clean_name: " Clean ".into(),
            url_name: "name".into(),
            abbreviation: Some(String::new()),
            released: Some("2026-01-02T00:00:00".into()),
            is_supplemental: false,
        };
        let targets = targets(3).unwrap();
        let seen = observed(&targets[0], 3, &set, &sender());
        assert_eq!(seen.external_id, " Clean ");
        assert_eq!(seen.label, " Name\u{200b} ");
        assert_eq!(seen.kind, Kind::Expansion);
        assert_eq!(seen.parents, ["3"]);
        assert_eq!(seen.metadata["isSupplemental"], "false");
        assert_eq!(seen.metadata["abbreviation"], "");
        assert_eq!(seen.released(), Some("2026-01-02"));
        assert!(seen.codes().is_empty());
        // Who saw it is a part of what is kept, so another operator who sees the same changes it.
        let other = Sender {
            grant: "h".into(),
            ..sender()
        };
        assert_ne!(observed(&targets[0], 3, &set, &other).hash, seen.hash);
    }
}
