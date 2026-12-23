use super::{POLICY, schedule};
use crate::{
    LIMIT,
    linkage::{self, Linkage, POLICY_KEY, Rules, rules},
};
use chase_sets_projection_runner::postgres::{
    Endpoint, Error, Handler,
    append::now,
    job::{Job, JobPass, Schedule, Write, run_job_fenced},
};
use chase_sets_settlement_fulfillment_source_runner::postgres::stopped;
use serde_json::Value;

/// `CLOSER_NAME`.
const CLOSER: &str = "account-linkage-closer";

/// `getAccountLinkageCloserCursor`.
pub(crate) const CURSOR: &str = "SELECT after_signal_kind, after_cluster_key
     FROM settlement_account_linkage_closer_cursors
     WHERE closer_name = $1";
/// `saveAccountLinkageCloserCursor`, with a cursor and without one.
pub(crate) const SAVE: &str = "INSERT INTO settlement_account_linkage_closer_cursors (
       closer_name, after_signal_kind, after_cluster_key, updated_at
     ) VALUES ($1, $2, $3, $4::text::timestamptz)
     ON CONFLICT (closer_name) DO UPDATE SET
       after_signal_kind = EXCLUDED.after_signal_kind,
       after_cluster_key = EXCLUDED.after_cluster_key,
       updated_at = EXCLUDED.updated_at";
pub(crate) const RESET: &str =
    "DELETE FROM settlement_account_linkage_closer_cursors WHERE closer_name = $1";
/// `getOrCreateAccountLinkageClusterHash`, whose 256 random bits come from the
/// server's strong source.
pub(crate) const CREATE: &str = "INSERT INTO settlement_account_linkage_clusters (
       signal_kind, cluster_key, cluster_hash, flagged, created_at, updated_at
     ) VALUES ($1, $2, encode(sha256(convert_to(concat(gen_random_uuid(), gen_random_uuid(), gen_random_uuid()), 'UTF8')), 'hex'), FALSE, $3::text::timestamptz, $3::text::timestamptz)
     ON CONFLICT (signal_kind, cluster_key) DO UPDATE SET
       cluster_key = EXCLUDED.cluster_key
     RETURNING cluster_hash";
/// `setAccountLinkageClusterFlagged`.
pub(crate) const MARK: &str = "UPDATE settlement_account_linkage_clusters
     SET flagged = $3, updated_at = $4::text::timestamptz
     WHERE signal_kind = $1 AND cluster_key = $2";

// `listAccountLinkageClusterCandidates` over the signals the policy enables.
macro_rules! instrument {
    () => {
        "SELECT
      'shared-instrument'::text AS signal_kind,
      instrument_cluster_key AS cluster_key,
      ARRAY_AGG(DISTINCT account_id ORDER BY account_id) AS account_ids
    FROM settlement_account_instrument_risk_sources
    WHERE active = TRUE AND instrument_cluster_key IS NOT NULL
    GROUP BY instrument_cluster_key
    HAVING COUNT(DISTINCT account_id) >= $1::text::bigint"
    };
}
macro_rules! address {
    () => {
        "SELECT
      'shared-address'::text AS signal_kind,
      address_cluster_key AS cluster_key,
      ARRAY_AGG(DISTINCT account_id ORDER BY account_id) AS account_ids
    FROM settlement_account_address_risk_sources
    WHERE active = TRUE AND address_cluster_key IS NOT NULL
    GROUP BY address_cluster_key
      HAVING COUNT(DISTINCT account_id) >= $1::text::bigint"
    };
}
macro_rules! neither {
    () => {
        "SELECT
      NULL::text AS signal_kind,
      NULL::text AS cluster_key,
      ARRAY[]::text[] AS account_ids
    WHERE FALSE AND $1::text::integer IS NULL"
    };
}
macro_rules! candidates {
    ($($eligible:expr),*) => {
        concat!(
            "WITH eligible AS (
      ",
            $($eligible,)*
            "
    ), reconciled AS (
      SELECT
        eligible.signal_kind,
        eligible.cluster_key,
        clusters.cluster_hash,
        eligible.account_ids
      FROM eligible
      LEFT JOIN settlement_account_linkage_clusters clusters
        USING (signal_kind, cluster_key)

      UNION ALL

      SELECT
        clusters.signal_kind,
        clusters.cluster_key,
        clusters.cluster_hash,
        NULL::text[] AS account_ids
      FROM settlement_account_linkage_clusters clusters
      WHERE clusters.flagged = TRUE
        AND NOT EXISTS (
          SELECT 1
          FROM eligible
          WHERE eligible.signal_kind = clusters.signal_kind
            AND eligible.cluster_key = clusters.cluster_key
        )
    )
    SELECT signal_kind, cluster_key, cluster_hash, account_ids
    FROM reconciled
    WHERE $2::text IS NULL OR (signal_kind, cluster_key) > ($2::text, $3::text)
    ORDER BY signal_kind, cluster_key
    LIMIT $4"
        )
    };
}
#[cfg(test)]
pub(crate) const BRANCHES: [&str; 3] = [instrument!(), address!(), neither!()];

pub(crate) const fn listing(rules: Rules) -> &'static str {
    match (rules.instrument, rules.address) {
        (true, true) => candidates!(instrument!(), "\nUNION ALL\n", address!()),
        (true, false) => candidates!(instrument!()),
        (false, true) => candidates!(address!()),
        (false, false) => candidates!(neither!()),
    }
}

/// One leased pass of `settlement.account-linkage-closer`.
pub async fn run_account_linkage(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&AccountLinkage, interval_ms, target, control, owner).await
}

/// A cluster enough accounts share, or one flagged that they no longer do.
pub struct Candidate {
    signal: String,
    key: String,
    /// None until the cluster is first flagged.
    hash: Option<String>,
    /// None for one to clear.
    accounts: Option<Vec<String>>,
    after: After,
}

/// What the pass does with its cursor once it has served a candidate. Only the
/// last one of a page moves it, and `cut_short` when time ends the pass first,
/// so a pass that fails starts again where it did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum After {
    Keep,
    /// There may be more: the next pass starts behind this candidate.
    Save,
    /// It was the last of all.
    Reset,
}

/// For the candidate at `index` of a page of `length`.
pub(crate) fn after(index: usize, length: usize) -> After {
    match (index + 1 == length, length as i64 == LIMIT) {
        (false, _) => After::Keep,
        (true, true) => After::Save,
        (true, false) => After::Reset,
    }
}

/// Public so the host's registry reads its schedule.
pub struct AccountLinkage;
impl Job for AccountLinkage {
    const SCHEDULE: Schedule = schedule("settlement.account-linkage-closer");
    type Item = Candidate;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Candidate>, Error> {
        let statement = handler.prepare(POLICY).await?;
        let documents = handler.query(&statement, &[&POLICY_KEY, &now()?]).await?;
        let document = documents.first().map(|row| row.try_get::<_, Value>(0));
        let rules = rules(document.transpose().map_err(|_| Error::State)?.as_ref());

        let statement = handler.prepare(CURSOR).await?;
        let cursors = handler.query(&statement, &[&CLOSER]).await?;
        let cursor = |column| {
            let value = cursors.first().map(|row| row.try_get::<_, String>(column));
            value.transpose().map_err(|_| Error::State)
        };
        let (signal, key) = (cursor(0)?, cursor(1)?);
        let statement = handler.prepare(listing(rules)).await?;
        let minimum = rules.minimum.to_string();
        let rows = handler
            .query(&statement, &[&minimum, &signal, &key, &LIMIT])
            .await?;
        if rows.is_empty() {
            let statement = handler.prepare(RESET).await?;
            handler.execute(&statement, &[&CLOSER]).await?;
        }
        let candidates = rows.iter().enumerate().map(|(index, row)| {
            Ok(Candidate {
                signal: row.try_get(0).map_err(|_| Error::State)?,
                key: row.try_get(1).map_err(|_| Error::State)?,
                hash: row.try_get(2).map_err(|_| Error::State)?,
                accounts: row.try_get(3).map_err(|_| Error::State)?,
                after: after(index, rows.len()),
            })
        });
        candidates.collect()
    }

    async fn run(&self, handler: &mut Handler<'_>, due: &Candidate) -> Result<bool, Error> {
        let now = now()?;
        let hash = match (&due.hash, &due.accounts) {
            (Some(hash), _) => hash.clone(),
            (None, Some(_)) => {
                let statement = handler.prepare(CREATE).await?;
                let rows = handler
                    .query(&statement, &[&due.signal, &due.key, &now])
                    .await?;
                let [row] = rows.as_slice() else {
                    return Err(Error::State);
                };
                row.try_get(0).map_err(|_| Error::State)?
            }
            (None, None) => return Err(Error::Handler),
        };
        let stream = linkage::stream(&hash);
        let history = handler.target_stream(&stream).await?;
        let linkage = Linkage::fold(&history).map_err(stopped)?;
        let events = match &due.accounts {
            Some(accounts) => linkage.flag(&hash, &due.signal, accounts),
            None => linkage.clear(&hash),
        };
        let write = Write {
            stream,
            length: history.len(),
            events: events.map_err(stopped)?,
        };
        let changed = handler
            .append_as(
                "usr_settlement_system",
                "acc_settlement_system",
                vec![write],
            )
            .await?;
        let statement = handler.prepare(MARK).await?;
        let flagged = due.accounts.is_some();
        handler
            .execute(&statement, &[&due.signal, &due.key, &flagged, &now])
            .await?;
        match due.after {
            After::Keep => {}
            After::Save => save(handler, due).await?,
            After::Reset => {
                let statement = handler.prepare(RESET).await?;
                handler.execute(&statement, &[&CLOSER]).await?;
            }
        }
        Ok(changed)
    }

    async fn cut_short(&self, handler: &mut Handler<'_>, last: &Candidate) -> Result<(), Error> {
        save(handler, last).await
    }
}

async fn save(handler: &mut Handler<'_>, last: &Candidate) -> Result<(), Error> {
    let statement = handler.prepare(SAVE).await?;
    handler
        .execute(&statement, &[&CLOSER, &last.signal, &last.key, &now()?])
        .await?;
    Ok(())
}
