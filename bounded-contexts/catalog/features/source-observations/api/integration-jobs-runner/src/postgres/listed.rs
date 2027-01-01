//! The sets that the marketplace listed when an operator's extension last read them.
use super::{Reads, at};
use chase_sets_catalog_sync_scope_planner::mapping::{Listed, Mapping};
use chase_sets_projection_runner::postgres::Error;
use tokio_postgres::types::Type;

/// `listNamedSets`, and what the transaction does with the rows it finds.
macro_rules! sets {
    ($then:literal) => {
        concat!(
            "SELECT unit_key, external_id, label, metadata->>'productLineId',
                    metadata->>'setNameId'
             FROM catalog_provider_scope_observations
             WHERE provider_key = 'tcgplayer' AND unit_key = ANY($1)
               AND scope_kind IN ('set', 'expansion')
               AND source_query_kind = 'set-names' AND language_code = 'en'
               AND parents = jsonb_build_array(metadata->>'productLineId')
               AND metadata->>'active' = 'true' AND metadata->>'grantId' IS NOT NULL
               AND metadata->>'cleanSetName' = external_id
               AND (external_id = ANY($2) OR label = ANY($2)
                    OR metadata->>'setNameId' = ANY($3))",
            $then
        )
    };
}

/// Those that any of these mappings may name.
pub async fn listed(db: &impl Reads, mappings: &[&Mapping]) -> Result<Vec<Listed>, Error> {
    found(db, mappings, sets!("")).await
}

/// The same, which then stay as they are until the transaction ends.
pub async fn held(db: &impl Reads, mappings: &[&Mapping]) -> Result<Vec<Listed>, Error> {
    found(db, mappings, sets!(" FOR SHARE")).await
}

async fn found(
    db: &impl Reads,
    mappings: &[&Mapping],
    sets: &'static str,
) -> Result<Vec<Listed>, Error> {
    let units: Vec<&str> = mappings.iter().map(|of| of.unit_key.as_str()).collect();
    let of = |said: fn(&Mapping) -> Option<&str>| -> Vec<&str> {
        mappings.iter().filter_map(|of| said(of)).collect()
    };
    let names = of(|of| of.set_name.as_deref());
    let ids = of(|of| of.set_id.as_deref());
    let rows = db
        .read(
            sets,
            &[
                (&units, Type::TEXT_ARRAY),
                (&names, Type::TEXT_ARRAY),
                (&ids, Type::TEXT_ARRAY),
            ],
        )
        .await?;
    let read = |row| {
        Ok(Listed {
            unit: at(row, 0)?,
            clean: at(row, 1)?,
            label: at(row, 2)?,
            line: at(row, 3)?,
            id: at(row, 4)?,
        })
    };
    rows.iter().map(read).collect()
}
