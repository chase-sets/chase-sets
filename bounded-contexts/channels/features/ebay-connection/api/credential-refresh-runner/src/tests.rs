use crate::maintenance::*;
use chase_sets_channels_connection_health_runner::health::{Opening, Outcome, Reason, State};
use chase_sets_channels_ebay::TokenSet;

const MAINTENANCE_TS: &str = include_str!("../../../domain/credential-maintenance.ts");
const REFRESH_TS: &str = include_str!("../../credential-refresh.ts");

/// Text without its line breaks and indentation.
fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Tokens from the start of 1970 whose access token ends at `until`.
fn tokens(until: &str) -> TokenSet {
    let text = format!(
        r#"{{"format":"ChannelOAuthTokenSet/v1","accessToken":"synthetic","refresh":{{"kind":"absent"}},"accessExpiresAt":{until},"issuedAt":"1970-01-01T00:00:00.000Z"}}"#
    );
    TokenSet::decode(text.as_bytes()).unwrap()
}

#[test]
fn tokens_are_due_when_the_incumbent_has_them_due() {
    let whole = tokens("\"1970-01-01T02:00:00.000Z\"");
    let due = 7_200_000 - LEAD;
    assert_eq!(first_due(&whole), Some(due));
    assert_eq!(next_due(&whole, due - 1), Some(due));
    assert_eq!(next_due(&whole, due), None);
    // The shortest that are ever refreshed, and those that end too soon for it.
    assert_eq!(
        first_due(&tokens("\"1970-01-01T00:37:30.001Z\"")),
        Some(SWEEP + 1)
    );
    for never in ["\"1970-01-01T00:37:30.000Z\"", "null"] {
        assert_eq!(first_due(&tokens(never)), None, "{never}");
    }

    let after = |attempt| again(attempt, 1);
    assert_eq!(after(1), Some(60_001));
    assert_eq!(after(5), Some(21_600_001));
    for none in [0, ATTEMPTS] {
        assert_eq!(after(none), None);
    }

    let incumbent = flat(MAINTENANCE_TS);
    let waits = BACKOFF.map(|wait| (wait / 1000).to_string()).join(", ");
    for rule in [
        &format!("sweepSeconds: {},", SWEEP / 1000),
        &format!("refreshLeadSeconds: {},", LEAD / 1000),
        &format!("retryBackoffSeconds: Object.freeze([{waits}]), maxAttempts: {ATTEMPTS},"),
        &format!("export const ebayMaintenanceRevision = \"{REVISION}\";"),
        "lifetime > (tuple.refreshLeadSeconds + tuple.sweepSeconds) * 1000",
        "return due > completedAt.getTime() ? new Date(due) : null;",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
}

/// The digests are recorded from `healthDigest`.
#[test]
fn health_knows_an_attempt_by_the_incumbent_names() {
    let attempt = Attempt {
        connection: "chn_1".into(),
        account: "acc_1".into(),
        generation: 2,
        cycle: 3,
        number: 4,
    };
    assert_eq!(
        attempt.work(),
        "28f3e584197014c0763f1708680789baee2ea3ce8e6bf5c7213aa2a0371066a7"
    );
    let first = "749a9412d63f11818e434367028aa8c8464ae6db64a2714f66756f72d58aa4bf";
    let fifth = "dad6fba6162e0a160d52f0489db8f77dcb24954c2656d7e7b435e409b8b011e0";
    let reason = |state| Reason {
        reason_code: Attempt::REASON.into(),
        generation: 4,
        fingerprint: "known".into(),
        state,
        consecutive_failures: 0,
        trailing_failures: 0,
        opening: Opening {
            source_work_id: "work".into(),
            source_attempt: 1,
            occurred_at: "1970-01-01T00:00:00.000Z".into(),
        },
        last_occurred_at: "1970-01-01T00:00:00.000Z".into(),
    };
    for (previous, outcome, named) in [
        (None, Outcome::Success, first),
        (None, Outcome::Failure, first),
        (Some(State::Closed), Outcome::Success, "known"),
        (Some(State::Closed), Outcome::Failure, fifth),
        (Some(State::Degraded), Outcome::Failure, "known"),
        (Some(State::Failing), Outcome::Success, "known"),
    ] {
        let previous = previous.map(reason);
        assert_eq!(attempt.fingerprint(previous.as_ref(), outcome), named);
    }
    let incumbent = flat(REFRESH_TS);
    for rule in [
        "previous && (success || previous.state !== \"closed\") ? previous.fingerprint : healthDigest([\"ebay-credential-reason\", claim.connection_id, (previous?.generation ?? 0) + 1]);",
        "sourceWorkId: healthDigest([ \"ebay-credential-refresh\", claim.connection_id, Number(claim.token_generation), ebayMaintenanceRevision, Number(claim.schedule_generation), ]), sourceAttempt: claim.attempt,",
        "sourceKind: \"credential\", reasonCode: \"credential\",",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
}

#[cfg(feature = "native-postgres")]
mod job {
    use super::*;
    use crate::postgres::*;
    use std::time::Duration;

    const SCHEDULE_TS: &str = include_str!("../../../read-model/refresh-schedule.ts");
    const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

    #[test]
    fn it_reads_and_writes_the_schedule_as_the_incumbent_does() {
        let page = flat(UNSCHEDULED)
            .replace(
                "c.connection_id,e.",
                "c.connection_id,c.token_generation,e.",
            )
            .replace("LIMIT $3", "LIMIT ${seedPage}");
        let first = flat(SCHEDULE_FIRST).replace(
            "$4::text::jsonb,1,0,$5::text::timestamptz,NULL,NULL,$6",
            "$4,$5,0,$6,NULL,NULL,$7",
        );
        let due = |sql| {
            let sql = flat(sql).replace("$1::text::timestamptz", "$1");
            let from = sql.find("WHERE due_at").unwrap();
            let to = sql.find("attempt<$2)").unwrap();
            format!("{}attempt<$4)", &sql[from..to])
        };
        let refresh = flat(REFRESH_TS);
        let schedule = flat(SCHEDULE_TS);
        for (sql, incumbent) in [
            (page, &refresh),
            (flat(SCHEDULED), &refresh),
            (flat(RECORD).replace("$5::text::jsonb", "$5"), &refresh),
            (first, &schedule),
            (flat(RETIRE), &schedule),
            (due(DUE), &schedule),
            (due(STILL_DUE), &schedule),
        ] {
            assert!(incumbent.contains(&sql), "{sql}");
        }
        assert_eq!(due(DUE), due(STILL_DUE));
        for (rule, incumbent) in [
            (format!("const seedPage = {PAGE};").as_str(), &refresh),
            (
                "const admitted = await scheduleCredentialRefresh(db, envelope, tokens, context, deps.now()); if (!admitted) await observe( db, { connection_id: envelope.connectionId, account_id: envelope.accountId, token_generation: String(envelope.tokenGeneration), schedule_generation: \"1\", attempt: 1,",
                &refresh,
            ),
            (
                "if (!sameGeneration) await retireCredentialRefresh(db, envelope.connectionId);",
                &schedule,
            ),
            (
                "// eBay was not asked, so this says nothing about the seller's grant. The claim keeps its attempt. throw error;",
                &refresh,
            ),
            (
                "ORDER BY COALESCE(lease_until,due_at),connection_id FOR UPDATE SKIP LOCKED LIMIT 1",
                &schedule,
            ),
            (
                "SET attempt=CASE WHEN r.lease_id IS NULL THEN r.attempt+1 ELSE r.attempt END, lease_id=$2,lease_until=$3 FROM candidate c",
                &schedule,
            ),
            (
                &format!("[at, randomUUID(), new Date(at.getTime() + {HELD}),"),
                &schedule,
            ),
            (
                "SET last_outcome=$6,due_at=$7,lease_id=NULL,lease_until=NULL",
                &schedule,
            ),
            (
                "const outcome = terminal ? \"terminal\" : exhausted ? \"exhausted\" : \"retryable\";",
                &schedule,
            ),
            (
                "const cycle = sameGeneration ? Number(prior.schedule_generation) + 1 : 1;",
                &schedule,
            ),
            (
                "attempt=0,due_at=EXCLUDED.due_at,lease_id=NULL,lease_until=NULL,last_outcome=EXCLUDED.last_outcome",
                &schedule,
            ),
            (
                "dueAt ? (prior ? \"succeeded\" : \"never\") : \"terminal\",",
                &schedule,
            ),
            (
                "audit: { performedByUserId: \"usr_channels_worker\", forAccountId: row.for_account_id },",
                &refresh,
            ),
            (
                "if (\"tokens\" in result && credentialDueAt(result.tokens, deps.now())) {",
                &refresh,
            ),
            (
                "await schedule.fail(db, claim, \"tokens\" in result || result.terminal);",
                &refresh,
            ),
            (
                "if (isDamagedCredential(error)) retained = \"damaged\";",
                &refresh,
            ),
            ("retained === \"damaged\" ? { terminal: true } :", &refresh),
            (
                "if (!isDamagedCredential(error)) throw error; const settled = await withPgTransaction(deps.db, (db) => deps.currentEnvelope(target, generation, (db, envelope) => admit(db, envelope, null), db), );",
                &refresh,
            ),
            ("const dueAt = !tokens ? null :", &schedule),
        ] {
            assert!(incumbent.contains(rule), "{rule}");
        }
    }

    #[test]
    fn it_keeps_the_incumbent_schedule_and_has_time_to_store_an_answer() {
        let schedule = CredentialRefresh::SCHEDULE;
        assert!(schedule.valid());
        assert!(flat(JOBS_TS).contains(&format!(
            "\"{}\", ebayCredentialMaintenancePolicy.defaultValue.sweepSeconds * 1000,",
            schedule.name
        )));
        let statement = Duration::from_secs(schedule.statement_seconds.get().into());
        let asking = chase_sets_channels_ebay::REFRESHING;
        // Even where one statement of each try waits its longest.
        let storing = STORING.iter().sum::<Duration>() + 4 * statement;
        assert_eq!(STORING.len(), 4);
        assert!(STARTING + statement <= ASKING);
        assert!(ASKING + asking + storing < schedule.pass_timeout);
        // The claim lasts for as long as eBay may take to answer.
        let held = Duration::from_millis(HELD.unsigned_abs());
        assert!(ASKING + asking < held);
    }
}
