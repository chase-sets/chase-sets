//! The policy the waitlist begins with, which each bootstrap makes sure of: `seedBetaWavePolicyIfMissing` of
//! `waitlist/api/seed.ts`. No route leads here.

use crate::{NAME, waves};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::{
    Definition, SOURCE,
    first::{self, Author, First},
};
use serde_json::{Value, json};

const AUTHOR: Author = Author {
    tenant: "tnt_public_presence",
    user: "usr_public_presence",
    account: "acc_public_presence",
};

/// `BETA_WAVE_LAUNCH_POLICY_VALUE`
pub(crate) fn launch() -> Value {
    let wave = |number: i64, opens: &str, invites: i64, exposure: i64| {
        json!({
            "waveNumber": number,
            "opensAt": opens,
            "inviteCount": invites,
            "rolloutExposurePercent": exposure,
        })
    };
    json!({
        "waves": [
            wave(1, "2026-07-31T00:00:00.000Z", 100, 10),
            wave(2, "2026-08-07T00:00:00.000Z", 250, 25),
            wave(3, "2026-08-14T00:00:00.000Z", 500, 50),
        ],
        "publicLaunchAt": "2026-09-01T00:00:00.000Z",
        "operationsGates": {
            "maxCheckoutFailureRatePercent": 2,
            "requireNearRealTimeProjections": true,
            "requireSupportWithinSoloOperatorCapacity": true,
        },
    })
}

/// How many were missing, and are there now.
pub async fn make_sure(db: &Pool) -> Result<usize, Failed> {
    let waves = First {
        policy: Definition {
            context: NAME,
            key: waves::POLICY,
            schema: "{ waves: [{ waveNumber, opensAt, inviteCount, rolloutExposurePercent }], publicLaunchAt, operationsGates }",
            source: SOURCE,
        },
        value: launch(),
        from: "2026-07-12T00:00:00.000Z",
    };
    first::make_sure(db, &[waves], AUTHOR).await
}
