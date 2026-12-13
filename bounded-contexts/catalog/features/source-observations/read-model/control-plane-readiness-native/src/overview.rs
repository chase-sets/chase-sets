//! Assembles the Catalog overview from authorized, materialized owner snapshots.
//! This is not a host, actor check, provider call, or data acquisition layer.

use catalog_scope_sync_count_quote::project_count_spend;
use serde::{Deserialize, Deserializer, Serialize, de::Error};
use serde_json::value::RawValue;

use crate::{
    ProjectionError, ProviderReadiness, Readiness,
    activity::{self, audit_lifecycle},
};

pub mod read;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    generated_at: String,
    #[serde(deserialize_with = "readiness_document")]
    readiness: ReadinessDocument,
    count_spend: Option<Box<RawValue>>,
    provider_send_window: Box<RawValue>,
    #[serde(flatten)]
    activity: activity::Activity,
    #[serde(flatten)]
    audit: audit_lifecycle::AuditLifecycle,
}

struct ReadinessDocument {
    wire: Box<RawValue>,
    typed: Readiness,
}

impl ReadinessDocument {
    fn from_owner(wire: Box<RawValue>) -> serde_json::Result<Self> {
        let typed = serde_json::from_str(wire.get())?;
        Ok(Self { wire, typed })
    }
}

fn readiness_document<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<ReadinessDocument, D::Error> {
    let wire = Box::<RawValue>::deserialize(deserializer)?;
    ReadinessDocument::from_owner(wire).map_err(D::Error::custom)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Projection<'a> {
    generated_at: &'a str,
    readiness: &'a RawValue,
    #[serde(flatten)]
    activity: activity::Projection<'a>,
    provider_readiness: Providers<'a>,
    audit_lifecycle: audit_lifecycle::Projection<'a>,
    provider_send_window: &'a RawValue,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Providers<'a> {
    generated_at: &'a str,
    providers: Vec<ProviderReadiness<'a>>,
}

#[derive(Debug)]
pub enum OverviewError {
    Readiness(ProjectionError),
    Activity(serde_json::Error),
}

pub fn project(input: &Snapshot) -> Result<Projection<'_>, OverviewError> {
    let generated_at = &input.generated_at;
    let readiness = &input.readiness.typed;
    let mut providers = crate::project(readiness).map_err(OverviewError::Readiness)?;
    if let Some(scrydex) = providers
        .iter_mut()
        .find(|provider| provider.provider_key == "scrydex")
    {
        scrydex.count_spend = Some(project_count_spend(
            input.count_spend.as_deref(),
            generated_at,
        ));
    }
    Ok(Projection {
        generated_at,
        readiness: &input.readiness.wire,
        activity: activity::project(readiness, generated_at, &input.activity)
            .map_err(OverviewError::Activity)?,
        provider_readiness: Providers {
            generated_at,
            providers,
        },
        audit_lifecycle: audit_lifecycle::project(
            readiness,
            generated_at,
            &input.activity,
            &input.audit,
        ),
        provider_send_window: &input.provider_send_window,
    })
}
