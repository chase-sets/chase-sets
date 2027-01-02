//! Keeps a set from being promoted while it is being imported: an import that is queued or running could still change
//! cards that the promotion has passed. `source-observation-set-imports.ts`.

use crate::Stop;
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Param, Pool, Session, Type};
use http::StatusCode;

/// A set is being imported while it waits in a batch, and while a provider's own job for it is open. Nothing ends a
/// sync that was interrupted while it queued its imports, so what a sync says of itself counts for nothing.
macro_rules! importing {
    ($($asked:tt)*) => {
        concat!(
            "WITH import AS MATERIALIZED (
         SELECT job_id, payload->>'syncRunId' AS sync_run_id
           FROM catalog_source_observation_integration_durable_jobs
          WHERE job_kind IN ('import', 'extension-sealed-products') AND status IN ('queued', 'running')
       ), importing AS (
         SELECT unit.scope_record_id
           FROM catalog_scope_sync_batch_units AS unit
           JOIN catalog_scope_sync_batches AS batch ON batch.batch_id = unit.batch_id
          WHERE (unit.state = 'queued' OR (unit.state = 'running' AND unit.sync_run_id IS NULL))
            AND batch.status IN ('queued', 'running')
         UNION
         SELECT run.payload->'scope'->'reference'->>'scopeRecordId'
           FROM import
           JOIN catalog_source_observation_integration_durable_jobs AS run
             ON run.job_id = import.sync_run_id AND run.job_kind = 'catalog-sync-scope'
         UNION
         SELECT state.scope_record_id
           FROM import
           JOIN catalog_scope_sync_state AS state ON state.last_job_id = import.job_id
       )
     ",
            $($asked)*
        )
    };
}

macro_rules! refusing {
    ($chosen:literal) => {
        importing!(
            "SELECT coalesce(record.name, importing.scope_record_id) AS name
       FROM importing
       LEFT JOIN catalog_scope_records AS record ON record.scope_record_id = importing.scope_record_id
      WHERE ",
            $chosen,
            "
      ORDER BY name ASC, importing.scope_record_id ASC"
        )
    };
}

/// `isCatalogSetBeingImported`
const ONE: &str = importing!("SELECT 1 FROM importing WHERE scope_record_id = $1 LIMIT 1");
const SET: &str = refusing!("importing.scope_record_id = $1");
const OBSERVATIONS: &str = refusing!(
    "EXISTS (
             SELECT 1
               FROM catalog_merge_candidates AS candidate
               JOIN catalog_merge_candidate_observations AS member ON member.candidate_id = candidate.candidate_id
              WHERE candidate.scope_record_id = importing.scope_record_id
                AND member.observation_id = ANY($1::text[])
           )"
);

/// Whether an import of the set has to end before it is promoted.
pub async fn is_open(db: &Pool, set: &str) -> Result<bool, Failed> {
    Ok(!rows::all(db, ONE, &[Bind::Text(set)]).await?.is_empty())
}

/// What somebody wants to promote.
pub enum Chosen<'a> {
    Set(&'a str),
    /// Those whose cards are in a set count for it.
    Observations(&'a [String]),
}

/// `refusePromotionDuringSetImport`: 409 with the names of the sets whose import has to end first.
pub async fn refuse(db: &mut Session, chosen: Chosen<'_>) -> Result<(), Stop> {
    let (sql, bind): (_, Param<'_>) = match &chosen {
        Chosen::Set(id) => (SET, (id, Type::TEXT)),
        Chosen::Observations(ids) => (OBSERVATIONS, (ids, Type::TEXT_ARRAY)),
    };
    let sets = db.query(sql, &[bind]).await?;
    if sets.is_empty() {
        return Ok(());
    }
    let names = sets.iter().map(|set| set.try_get(0));
    let names: Vec<&str> = names
        .collect::<Result<_, _>>()
        .map_err(|_| rows::unread())?;
    let told = told(&names.join(", "));
    let refused = Answer::error(StatusCode::CONFLICT, "set_import_running", &told);
    Err(Stop::Told(refused))
}

fn told(sets: &str) -> String {
    format!(
        "Nothing was promoted, because an import is still queued or running for: {sets}. Promote when it has ended. If it no longer moves, cancel it; one in a batch is cancelled with its batch."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const RULE: &str = include_str!(
        "../../../../features/source-observations/api/source-observation-set-imports.ts"
    );
    const WORDS: &str = include_str!(
        "../../../../features/source-observations/ui/localization/locales/en/api-detail-mapping.ts"
    );

    fn flat(text: &str) -> String {
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    fn between<'a>(text: &'a str, from: &str, to: &str) -> &'a str {
        let (_, rest) = text.split_once(from).expect(from);
        rest.split_once(to).expect(to).0
    }

    #[test]
    fn the_statements_are_the_incumbents() {
        let sets = between(RULE, "const setsBeingImportedSql = `", "`;");
        let asked = between(RULE, "db.query<{ name: string }>(\n    `", "`,");
        let asked = asked.replace("${setsBeingImportedSql}", sets);
        let observations = between(RULE, "          `EXISTS", "`,");
        for (ours, chosen) in [
            (SET, "importing.scope_record_id = $1".to_owned()),
            (OBSERVATIONS, format!("EXISTS{observations}")),
        ] {
            assert_eq!(flat(ours), flat(&asked.replace("${isChosen}", &chosen)));
        }
        assert!(RULE.contains("\"importing.scope_record_id = $1\""));
        let one = between(RULE, "db.query(\n    `", "`,");
        assert_eq!(
            flat(ONE),
            flat(&one.replace("${setsBeingImportedSql}", sets))
        );
    }

    #[test]
    fn a_refusal_names_the_sets() {
        let words = between(
            WORDS,
            "api.route.promotion.set.import.running\":\n    \"",
            "\",\n",
        );
        assert_eq!(
            told("Base Set, Skyridge"),
            words.replace("{sets}", "Base Set, Skyridge")
        );
    }
}
