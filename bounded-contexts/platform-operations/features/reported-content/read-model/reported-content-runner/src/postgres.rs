use crate::policy::REPEAT_OWNER_WINDOW_DAYS;
use crate::response::{self, Response, Unread};
use crate::{
    ACKNOWLEDGED_SQL, ACTION_HISTORY_SQL, ACTION_SQL, ATTENTION_SOURCE, ATTENTION_TOPIC,
    AUTO_UNLISTED_SQL, MARKETPLACE, MARKETPLACE_ORDER, MARKETPLACE_PATCH, OPERATOR_UNLISTED_SQL,
    OPERATORS, OPERATORS_ORDER, OPERATORS_PATCH, PROFILES, PROFILES_ORDER, PROFILES_PATCH,
    REPORT_SQL, RESPONSE_SQL, Statement, Step, Stop, TARGETS_SQL, attention_topic, invalidation,
    plan,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        realtime::{self, Patch},
    },
    recovery::Reset,
};
use tokio_postgres::Row;
use tokio_postgres::types::{Format, FromSql, IsNull, ToSql, Type, to_sql_checked};

/// `refreshReportedContentResponses` gives up after this many reads that each
/// lost a compare-and-swap.
const REFRESH_ATTEMPTS: usize = 8;

/// The group's source endpoints, one per member in its order.
pub struct Sources<'a> {
    pub identity: Endpoint<'a>,
    pub marketplace: Endpoint<'a>,
    pub platform_operations: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 3] {
        [self.identity, self.marketplace, self.platform_operations]
    }
}

/// Identity, Marketplace, then Platform Operations under the group lease,
/// each from its own source endpoint. None means contention. The result is
/// returned only once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Profiles, Marketplace, Operators),
        &sources.members(),
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over its three
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Profiles, Marketplace, Operators),
        &sources.members(),
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Profiles, Marketplace, Operators),
        &sources.members(),
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// A value bound as node-postgres binds it: in text format, with null and
/// undefined as SQL NULL, for the types the server infers for the statement's
/// placeholders.
struct TextBind<'a>(Option<&'a str>);

impl std::fmt::Debug for TextBind<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextBind")
    }
}
impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::BOOL | Type::INT4 | Type::TIMESTAMPTZ | Type::JSONB
        )
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(s) => {
                out.extend_from_slice(s.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// The placeholder types PostgreSQL infers for each statement.
const STATEMENTS: [(&str, &[Type]); 8] = [
    (
        REPORT_SQL,
        &[
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
            Type::JSONB,
            Type::JSONB,
            Type::TIMESTAMPTZ,
            Type::TIMESTAMPTZ,
        ],
    ),
    (OPERATOR_UNLISTED_SQL, &[Type::TEXT, Type::TIMESTAMPTZ]),
    (
        AUTO_UNLISTED_SQL,
        &[
            Type::TEXT,
            Type::TIMESTAMPTZ,
            Type::TEXT,
            Type::INT4,
            Type::TIMESTAMPTZ,
        ],
    ),
    (
        ACKNOWLEDGED_SQL,
        &[Type::TEXT, Type::TEXT, Type::TIMESTAMPTZ, Type::JSONB],
    ),
    (
        ACTION_SQL,
        &[
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
            Type::TIMESTAMPTZ,
            Type::TEXT,
            Type::TEXT,
        ],
    ),
    (ACTION_HISTORY_SQL, &[Type::TEXT, Type::TEXT, Type::JSONB]),
    (TARGETS_SQL, &[Type::TEXT, Type::TEXT, Type::INT4]),
    (
        RESPONSE_SQL,
        &[
            Type::TEXT,
            Type::TEXT,
            Type::INT4,
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
            Type::TIMESTAMPTZ,
            Type::TIMESTAMPTZ,
            Type::TIMESTAMPTZ,
            Type::TIMESTAMPTZ,
            Type::TEXT,
            Type::BOOL,
            Type::TEXT,
        ],
    ),
];

/// Runs one of this port's statements in the pass's transaction.
async fn query(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[Option<String>],
) -> Result<Vec<Row>, Error> {
    let types = STATEMENTS
        .iter()
        .find(|(known, _)| *known == sql)
        .map(|(_, types)| *types)
        .ok_or(Error::State)?;
    let stmt = handler.prepare(sql).await?;
    if values.len() != types.len() || stmt.params() != types {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = values.iter().map(|v| TextBind(v.as_deref())).collect();
    let params: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &params).await
}

/// A throw in the incumbent handler quarantines the stream on both sides. A
/// row the incumbent's page read refuses itself, or a value this port does
/// not evaluate, stalls the member.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Time | Stop::Coercion(_) => Error::State,
    }
}

/// The handler's steps in the order it awaits them, then the wrapper's patch
/// in the same transaction, whether or not a statement matched a row.
async fn apply(handler: &Handler<'_>, row: &Fact, patch_name: &str) -> Result<(), Error> {
    let Some(steps) = plan(row).map_err(stopped)? else {
        return Ok(());
    };
    for step in steps {
        match step {
            Step::Run(Statement { sql, values }) => {
                query(handler, sql, &values).await?;
            }
            Step::Refresh {
                target_type,
                target_id,
            } => refresh(handler, target_type, target_id).await?,
        }
    }
    let topics = [ATTENTION_TOPIC.to_owned()];
    realtime::record_with(
        handler,
        &Patch {
            source_global_position: row.position,
            projection_name: patch_name,
            patch_key: ATTENTION_SOURCE,
            topics: &topics,
            recorded_at: &row.recorded_at,
            patch: &invalidation(patch_name),
        },
        attention_topic,
    )
    .await
}

/// `refreshReportedContentResponses(db, targetType, targetId)`.
async fn refresh(
    handler: &Handler<'_>,
    target_type: String,
    target_id: String,
) -> Result<(), Error> {
    let target = [
        Some(target_type),
        Some(target_id),
        Some(REPEAT_OWNER_WINDOW_DAYS.to_string()),
    ];
    for _ in 0..REFRESH_ATTEMPTS {
        let mut conflict = false;
        for row in query(handler, TARGETS_SQL, &target).await? {
            let stored = stored(&row)?;
            let derived = response::derive(&stored.row).map_err(|Unread| Error::State)?;
            conflict |= query(handler, RESPONSE_SQL, &binds(stored, derived))
                .await?
                .is_empty();
        }
        if !conflict {
            return Ok(());
        }
    }
    Err(Error::Handler)
}

/// One row of the refresh read: its key, the version the update compares and
/// the columns the derivation uses.
struct Stored {
    target_type: String,
    target_id: String,
    version: i32,
    row: response::Row,
}

/// The read selects `q.*` and then `last_action_at` and `response_removed_at`
/// again as text. node-postgres keeps the last column of a name, so those
/// two and the count are read from the end.
fn stored(row: &Row) -> Result<Stored, Error> {
    fn named<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
        row.try_get(name).map_err(|_| Error::State)
    }
    fn from_end<'a, T: FromSql<'a>>(row: &'a Row, back: usize) -> Result<T, Error> {
        let at = row.len().checked_sub(back).ok_or(Error::State)?;
        row.try_get(at).map_err(|_| Error::State)
    }
    Ok(Stored {
        target_type: named(row, "target_type")?,
        target_id: named(row, "target_id")?,
        version: named(row, "response_version")?,
        row: response::Row {
            status: named(row, "status")?,
            reports: named(row, "reports")?,
            last_action: named(row, "last_action")?,
            last_action_at: from_end(row, 3)?,
            removed_at: from_end(row, 2)?,
            acknowledgements: named(row, "response_acknowledgements")?,
            prior_dispositions: from_end(row, 1)?,
        },
    })
}

/// The compare-and-swap update's binds, in its order.
fn binds(stored: Stored, response: Response) -> [Option<String>; 13] {
    let text = |value: Option<&str>| value.map(str::to_owned);
    [
        Some(stored.target_type),
        Some(stored.target_id),
        Some(stored.version.to_string()),
        text(Some(response.severity)),
        text(response.policy_revision),
        text(response.policy_code),
        response.started_at,
        response.acknowledged_at,
        response.acknowledge_due_at,
        response.disposition_due_at,
        text(Some(response.accountable_role)),
        Some(response.open.to_string()),
        Some(response.status),
    ]
}

macro_rules! member {
    ($name:ident, $replay:expr, $order:expr, $patch:expr) => {
        struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const ORDER: u32 = $order;
            // context.json: the group resets by replay alone, over its three subscriptions.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                apply(handler, row, $patch).await
            }
        }
    };
}
member!(Profiles, PROFILES, PROFILES_ORDER, PROFILES_PATCH);
member!(
    Marketplace,
    MARKETPLACE,
    MARKETPLACE_ORDER,
    MARKETPLACE_PATCH
);
member!(Operators, OPERATORS, OPERATORS_ORDER, OPERATORS_PATCH);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("lst_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"lst_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for (sql, types) in STATEMENTS {
            assert!(types.iter().all(TextBind::accepts), "{sql}");
            let placeholders = (1..=types.len())
                .filter(|n| sql.contains(&format!("${n}")))
                .count();
            assert_eq!(placeholders, types.len(), "{sql}");
            assert!(!sql.contains(&format!("${}", types.len() + 1)), "{sql}");
        }
        for ty in [Type::JSON, Type::TEXT_ARRAY, Type::NUMERIC, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_handler_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Time, Stop::Coercion("threshold")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    /// The update's binds follow `response-state.ts`'s order.
    #[test]
    fn a_response_binds_in_the_update_order() {
        let stored = Stored {
            target_type: "listing".into(),
            target_id: "lst_1".into(),
            version: 7,
            row: response::Row {
                status: "needs-review".into(),
                reports: serde_json::json!([]),
                last_action: None,
                last_action_at: None,
                removed_at: None,
                acknowledgements: serde_json::json!([]),
                prior_dispositions: 0,
            },
        };
        let derived = Response {
            severity: "high",
            policy_revision: Some("r"),
            policy_code: None,
            started_at: Some("s".into()),
            acknowledged_at: None,
            acknowledge_due_at: Some("a".into()),
            disposition_due_at: Some("d".into()),
            accountable_role: "Founder",
            open: true,
            status: "needs-review".into(),
        };
        assert_eq!(
            binds(stored, derived).each_ref().map(Option::as_deref),
            [
                Some("listing"),
                Some("lst_1"),
                Some("7"),
                Some("high"),
                Some("r"),
                None,
                Some("s"),
                None,
                Some("a"),
                Some("d"),
                Some("Founder"),
                Some("true"),
                Some("needs-review"),
            ]
        );
    }
}
