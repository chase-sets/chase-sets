//! The moment from which marketplace label postage counts, which each bootstrap makes sure of for the workers:
//! `activateMarketplaceLabelPostage` of `label-postage-policy.ts`. No route leads here.

use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Pool, Type, column};
use chase_sets_settlement_fulfillment_source_runner::{ACTIVATION_SQL, POLICY};

const ACTIVATE: &str = "INSERT INTO settlement_marketplace_label_postage_activation \
    (singleton, policy_version, activated_at) VALUES (true, $1, clock_timestamp()) ON CONFLICT (singleton) DO NOTHING";

/// Whether none was stored. It is now then, by the database's clock. One that is stored stays.
pub async fn make_sure(db: &Pool) -> Result<bool, Failed> {
    let mut session = db.session().await?;
    let made = session.execute(ACTIVATE, &[(&POLICY, Type::TEXT)]).await?;
    let rows = session.query(ACTIVATION_SQL, &[]).await?;
    let version: Option<String> = rows.first().map(|row| column(row, 0)).transpose()?;
    (version.as_deref() == Some(POLICY))
        .then_some(made > 0)
        .ok_or_else(|| {
            Failed("Marketplace label postage activation policy version is invalid.".into())
        })
}
