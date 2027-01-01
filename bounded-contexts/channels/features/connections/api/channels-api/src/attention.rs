//! What on one connection waits for its seller: `connection-attention/read-model/query.ts`.

mod resolve;

pub use resolve::*;

use crate::{Row, coded, column, count, cursor, iso, millis, safe, text, whole};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_channels_connection_health_runner::health::{self, Reason, State};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Value, json};

/// `manualAttentionQuerySql`
macro_rules! by_hand {
    () => {
        "SELECT DISTINCT ON (run.connection_id)
              run.connection_id,run.state AS run_state,clamp.state AS clamp_state,
              greatest(run.updated_at,coalesce(clamp.updated_at,run.updated_at)) AS observed_at
         FROM channel_sync_runs AS run
         JOIN channel_connections AS connection ON connection.connection_id=run.connection_id
         LEFT JOIN channels_manual_sync_clamp_status AS clamp ON clamp.run_id=run.run_id
        WHERE connection.account_id=$1 AND run.claimant_kind='manual'
          AND run.state IN ('composed','application-unknown')
        ORDER BY run.connection_id,run.sequence DESC"
    };
}

/// `openDifferenceMemberSql`
macro_rules! open_member {
    () => {
        "member->>'settlement'='open' AND member->>'identity'<>'finding:snapshot-age'
          AND (member->>'kind'='structural' OR (member->>'kind'='foreign-edit' AND (EXISTS (SELECT 1 FROM channel_reconciliation_items AS found
      JOIN channels_channel_listing_links AS link ON link.connection_id=found.connection_id
        AND link.channel_listing_id=found.channel_listing_id
        AND link.last_desired_state_hash=found.expected_material_fingerprint
      WHERE found.connection_id=run.connection_id AND found.channel_listing_id=substr(member->>'identity',9)
        AND found.classification='foreign-edit' AND found.compared_values IS NOT NULL
        AND found.observed_fingerprint=member->>'observedFingerprint'
        AND found.expected_material_fingerprint=member->>'expectedFingerprint')
    AND NOT EXISTS (SELECT 1 FROM channel_drift_decisions AS decision
      WHERE decision.connection_id=run.connection_id AND decision.channel_listing_id=substr(member->>'identity',9)
        AND decision.revision>(member->>'decisionRevision')::bigint)
    AND NOT EXISTS (SELECT 1 FROM channel_outbound_operations AS operation
      WHERE operation.connection_id=run.connection_id AND operation.channel_listing_id=substr(member->>'identity',9)
        AND operation.status='pending')
    AND NOT EXISTS (SELECT 1 FROM channel_outbound_operations AS operation
      WHERE operation.connection_id=run.connection_id AND operation.channel_listing_id=substr(member->>'identity',9)
        AND operation.status='in-flight'))))"
    };
}

/// `openEbayListingChangesSql`
macro_rules! open_ebay {
    () => {
        "SELECT sale.connection_id,look.found_at AS opened_at FROM channels_ebay_sale_links sale JOIN channel_connections connection ON connection.connection_id=sale.connection_id
  AND connection.account_id=sale.account_id AND connection.provider_key='ebay' AND connection.status<>'disconnected' JOIN channels_channel_listing_links link ON link.connection_id=sale.connection_id
  AND link.listing_id=sale.listing_id AND link.external_listing_id=sale.external_listing_id
  AND link.external_offer_id IS NOT NULL AND sale.ended_at IS NULL
  JOIN channels_ebay_listing_looks look ON look.connection_id=sale.connection_id AND look.external_listing_id=sale.external_listing_id
  AND look.variation=sale.variation AND look.confirmed AND look.answer IS NULL
    AND look.wanted_hash=link.last_desired_state_hash AND NOT EXISTS (SELECT 1 FROM channel_outbound_operations operation
  WHERE operation.connection_id=link.connection_id AND operation.channel_listing_id=link.channel_listing_id
    AND operation.status IN ('pending','in-flight')) WHERE sale.account_id=$1
   UNION ALL SELECT sale.connection_id,sale.ended_at FROM channels_ebay_sale_links sale JOIN channel_connections connection ON connection.connection_id=sale.connection_id
  AND connection.account_id=sale.account_id AND connection.provider_key='ebay' AND connection.status<>'disconnected'
  JOIN channels_listing_publication_facts listing ON listing.listing_id=sale.listing_id
    AND listing.account_id=sale.account_id AND listing.listing_status='active'
  LEFT JOIN channels_ebay_listing_looks look ON look.connection_id=sale.connection_id AND look.external_listing_id=sale.external_listing_id
  AND look.variation=sale.variation WHERE sale.account_id=$1 AND sale.ended_at>now()-interval '2592000 seconds'
  AND (look.end_seen_at IS NULL OR look.end_seen_at<sale.ended_at)
  AND NOT EXISTS (SELECT 1 FROM channels_ebay_sale_links newer WHERE newer.connection_id=sale.connection_id
    AND newer.listing_id=sale.listing_id AND (newer.ended_at IS NULL OR newer.ended_at>sale.ended_at))"
    };
}

/// The connections of an account that wait for its seller, the most urgent first.
pub const WAITING: &str = concat!(
    "
    WITH manual AS (",
    by_hand!(),
    "), health AS (SELECT health.connection_id, reason, (reason->'opening'->>'occurredAt')::timestamptz AS opened_at
  FROM channel_connection_health AS health CROSS JOIN LATERAL jsonb_array_elements(health.reasons) AS reason
  WHERE health.account_id=$1 AND reason->>'state' <> 'closed'
    AND NOT (reason->>'reasonCode'='drift' AND EXISTS (
      SELECT 1 FROM channel_reconciliation_state AS run WHERE run.connection_id=health.connection_id
        AND run.account_id=health.account_id AND run.provider_key<>'tcgplayer'
        AND run.drift_generation->>'fingerprint'=reason->>'fingerprint'
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(run.drift_generation->'members') AS member
          WHERE member->>'kind' IN ('foreign-edit','structural'))))
    AND NOT EXISTS (SELECT 1 FROM channel_connection_attention AS attention
      WHERE attention.account_id=$1 AND attention.connection_id=health.connection_id
        AND attention.reason_code=reason->>'reasonCode'
        AND attention.reason_generation=(reason->>'generation')::bigint
        AND attention.fingerprint=reason->>'fingerprint' AND attention.resolved_at IS NOT NULL)),
    drift AS (SELECT run.connection_id, run.updated_at AS opened_at
  FROM channel_reconciliation_state AS run
  JOIN channel_connections AS connection ON connection.connection_id=run.connection_id
    AND connection.account_id=run.account_id AND connection.status<>'disconnected'
  WHERE run.account_id=$1 AND run.provider_key='tcgplayer' AND run.drift_generation IS NOT NULL
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(run.drift_generation->'members') AS member
      WHERE ",
    open_member!(),
    ") UNION ALL ",
    open_ebay!(),
    "),
    eligible AS (SELECT connection_id, observed_at::timestamptz AS opened_at,
      CASE WHEN clamp_state='recovery' OR run_state='application-unknown' THEN $3::int ELSE $4::int END AS severity_rank FROM manual
      UNION ALL SELECT connection_id, opened_at,
        CASE WHEN reason->>'state'='failing' THEN $2::int ELSE $3::int END AS severity_rank FROM health
      UNION ALL SELECT connection_id,opened_at,$3::int FROM drift
      UNION ALL SELECT connection_id,opened_at,$3::int FROM channel_order_attention WHERE account_id=$1 AND resolved_at IS NULL)
    SELECT connection_id FROM eligible GROUP BY connection_id
    ORDER BY max(severity_rank) DESC, min(opened_at), connection_id LIMIT 100"
);

pub const ONE: &str =
    "SELECT connection_id FROM channel_connections WHERE account_id=$1 AND connection_id=$2";

pub const MANUAL: &str = concat!(
    "SELECT * FROM (",
    by_hand!(),
    ") AS manual WHERE connection_id = ANY($2::text[])"
);

pub const HEALTH: &str = "SELECT connection_id,
    jsonb_build_object('policyRevision',policy_revision,'evaluationGeneration',evaluation_generation,
      'state',state,'reasons',reasons,'observedAt',observed_at) AS snapshot
    FROM channel_connection_health WHERE account_id=$1 AND connection_id=ANY($2::text[])";

pub const ANSWERED: &str = concat!(
    "
      SELECT connection.connection_id,attention.reason_code,attention.reason_generation::text,attention.fingerprint,
        CASE WHEN ebay.total IS NOT NULL THEN ebay.total WHEN run.drift_generation IS NULL THEN NULL ELSE (
          SELECT count(*)::int FROM jsonb_array_elements(run.drift_generation->'members') AS member
          WHERE ",
    open_member!(),
    "
        ) END AS affected_count,
        CASE WHEN run.drift_generation IS NULL OR connection.provider_key='tcgplayer' THEN NULL ELSE EXISTS (
          SELECT 1 FROM jsonb_array_elements(run.drift_generation->'members') AS member
          WHERE member->>'kind' IN ('foreign-edit','structural')) END AS drift_visible,
        CASE WHEN ebay.total IS NOT NULL THEN ebay.opened_at
          WHEN connection.provider_key='tcgplayer' AND connection.status<>'disconnected'
          THEN run.updated_at END AS drift_observed_at
      FROM channel_connections AS connection
      LEFT JOIN channel_connection_health AS health ON health.connection_id=connection.connection_id AND health.account_id=connection.account_id
      LEFT JOIN channel_reconciliation_state AS run ON run.connection_id=connection.connection_id AND run.account_id=connection.account_id
        AND (connection.provider_key='tcgplayer'
          OR health.reasons @> jsonb_build_array(jsonb_build_object('reasonCode','drift','fingerprint',run.drift_generation->>'fingerprint')))
      LEFT JOIN (SELECT connection_id,count(*)::int AS total,max(opened_at) AS opened_at
        FROM (",
    open_ebay!(),
    ") AS open GROUP BY connection_id) AS ebay ON ebay.connection_id=connection.connection_id
      LEFT JOIN channel_connection_attention AS attention ON attention.connection_id=connection.connection_id
        AND attention.account_id=connection.account_id AND attention.resolved_at IS NOT NULL
        AND health.reasons @> jsonb_build_array(jsonb_build_object('reasonCode',attention.reason_code,'generation',attention.reason_generation,'fingerprint',attention.fingerprint))
      WHERE connection.account_id=$1 AND connection.connection_id=ANY($2::text[])"
);

pub const ORDERS: &str = "SELECT connection_id,
      (SELECT coalesce(jsonb_agg(page ORDER BY order_reference,reason),'[]'::jsonb) FROM (
        SELECT order_reference,reason,generation::text,opened_at,jsonb_array_length(affected_lines) AS affected_line_count
        FROM channel_order_attention WHERE account_id=$1 AND connection_id=selected.connection_id AND resolved_at IS NULL
          AND (order_reference,reason)>($3,$4) ORDER BY order_reference,reason LIMIT 101
      ) AS page) AS items,
      (SELECT count(*)::int FROM (
        SELECT 1 FROM channel_order_attention WHERE account_id=$1 AND connection_id=selected.connection_id
          AND resolved_at IS NULL LIMIT 101
      ) AS bounded) AS total
    FROM unnest($2::text[]) AS selected(connection_id)";

pub const CONNECTOR: &str = "
WITH selected AS (
  SELECT connection.connection_id FROM channel_connections AS connection
  WHERE connection.account_id=$1 AND connection.connection_id=ANY($2::text[])
), export_activity AS (
  SELECT connection_id, count(*) FILTER (WHERE status='pending')::int AS queued,
    max(terminal_at) FILTER (WHERE status='succeeded') AS last_succeeded_at,
    min(first_claimed_at) FILTER (WHERE status='in-flight') AS in_flight_since
  FROM channel_live_export_operations WHERE connection_id IN (SELECT connection_id FROM selected) GROUP BY connection_id
), pull_activity AS (
  SELECT connection_id, count(*) FILTER (WHERE status='pending')::int AS queued,
    max(terminal_at) FILTER (WHERE status='succeeded') AS last_succeeded_at,
    min(first_claimed_at) FILTER (WHERE status='in-flight') AS in_flight_since
  FROM channel_order_pull_operations WHERE connection_id IN (SELECT connection_id FROM selected) GROUP BY connection_id
), batch_activity AS (
  SELECT connection_id, count(*) FILTER (WHERE state='composed')::int AS queued,
    max(updated_at) FILTER (WHERE state='applied') AS last_succeeded_at,
    min(created_at) FILTER (WHERE state IN ('claimed','awaiting-verification')) AS in_flight_since
  FROM channel_sync_runs WHERE claimant_kind='connector' AND connection_id IN (SELECT connection_id FROM selected)
  GROUP BY connection_id
)
SELECT selected.connection_id,
  export_newest.operation_id AS export_operation_id, export_newest.outcome->>'kind' AS export_outcome_kind,
  export_newest.outcome->>'reason' AS export_reason, export_newest.terminal_at AS export_terminal_at,
  pull_newest.operation_id AS pull_operation_id, pull_newest.outcome->>'kind' AS pull_outcome_kind,
  pull_newest.outcome->>'reason' AS pull_reason, pull_newest.terminal_at AS pull_terminal_at,
  coalesce((
    SELECT newest.outcome->>'kind' IN ('live-export-unknown','order-pull-unknown')
      AND newest.outcome->>'reason'='session-lost'
    FROM (SELECT export_newest.outcome, export_newest.terminal_at
      UNION ALL SELECT pull_newest.outcome, pull_newest.terminal_at) AS newest
    WHERE newest.terminal_at IS NOT NULL
    ORDER BY newest.terminal_at DESC, coalesce(newest.outcome->>'reason'='session-lost', false) DESC LIMIT 1
  ), false) AS sign_in_needed,
  batch_newest.run_id AS batch_run_id, batch_newest.state AS batch_state, batch_newest.updated_at AS batch_updated_at,
  export_activity.connection_id IS NOT NULL AS export_work, export_activity.last_succeeded_at AS export_last_succeeded_at,
  export_activity.queued AS export_queued, export_activity.in_flight_since AS export_in_flight_since,
  pull_activity.connection_id IS NOT NULL AS pull_work, pull_activity.last_succeeded_at AS pull_last_succeeded_at,
  pull_activity.queued AS pull_queued, pull_activity.in_flight_since AS pull_in_flight_since,
  batch_activity.connection_id IS NOT NULL AS batch_work, batch_activity.last_succeeded_at AS batch_last_succeeded_at,
  batch_activity.queued AS batch_queued, batch_activity.in_flight_since AS batch_in_flight_since
FROM selected
LEFT JOIN LATERAL (
  SELECT operation_id, outcome, terminal_at FROM channel_live_export_operations
  WHERE connection_id=selected.connection_id AND terminal_at IS NOT NULL
  ORDER BY terminal_at DESC, operation_id DESC LIMIT 1
) AS export_newest ON true
LEFT JOIN LATERAL (
  SELECT operation_id, outcome, terminal_at FROM channel_order_pull_operations
  WHERE connection_id=selected.connection_id AND terminal_at IS NOT NULL
  ORDER BY terminal_at DESC, operation_id DESC LIMIT 1
) AS pull_newest ON true
LEFT JOIN LATERAL (
  SELECT run_id, state, updated_at FROM channel_sync_runs
  WHERE connection_id=selected.connection_id AND claimant_kind='connector'
  ORDER BY sequence DESC LIMIT 1
) AS batch_newest ON true
LEFT JOIN export_activity ON export_activity.connection_id=selected.connection_id
LEFT JOIN pull_activity ON pull_activity.connection_id=selected.connection_id
LEFT JOIN batch_activity ON batch_activity.connection_id=selected.connection_id";

/// `ChannelAttentionError` and `ChannelHealthError`, by their codes.
const ABSENT: &str = "connection-not-found";
const ATTENTION: &str = "invalid-attention-contract";
const STORED: &str = "invalid-health-contract";

/// `channelHealthStates`
pub const STATES: [&str; 4] = ["unknown", "healthy", "degraded", "failing"];

/// `liveExportUnknownReasons`
pub const EXPORT: [&str; 8] = [
    "authority-unavailable",
    "session-lost",
    "download-unproven",
    "raw-unreadable",
    "parse-refused",
    "cap-exceeded",
    "admission-ambiguous",
    "budget-exceeded",
];

/// `orderPullUnknownReasons`
pub const PULL: [&str; 6] = [
    "authority-unavailable",
    "completeness-unproven",
    "budget-exceeded",
    "session-lost",
    "admission-ambiguous",
    "recovery-content-changed",
];

/// How many orders a page has, and how far both counts go.
const PAGE: usize = 100;

/// Why there is no answer: a refusal the route says, or a failure it does not.
#[derive(Debug, PartialEq)]
enum Stop {
    Refused(&'static str),
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

/// `GET /connections/{connectionId}/attention`
pub async fn open(db: &Pool, account: &str, id: &str, query: &Query) -> Result<Answer, Failed> {
    match read(db, account, id, query.get("orderCursor")).await {
        Ok(told) => Ok(Answer::ok(told)),
        Err(Stop::Failed(failed)) => Err(failed),
        Err(Stop::Refused(ABSENT)) => Ok(coded(StatusCode::NOT_FOUND, ABSENT)),
        Err(Stop::Refused(code)) => Ok(coded(StatusCode::BAD_REQUEST, code)),
    }
}

async fn read(db: &Pool, account: &str, id: &str, from: Option<&str>) -> Result<Value, Stop> {
    if !health::identity(account) || !health::identity(id) {
        return Err(Stop::Refused(STORED));
    }
    let own = [Bind::Text(account), Bind::Text(id)];
    if rows::all(db, ONE, &own).await?.is_empty() {
        return Err(Stop::Refused(ABSENT));
    }
    let after = after(from).ok_or(Stop::Refused(ATTENTION))?;
    of_one(db, account, id, after).await
}

/// Every connection of an account that waits for its seller, each as [`open`] tells it.
pub async fn of_account(db: &Pool, account: &str) -> Result<Vec<Value>, Failed> {
    if !health::identity(account) {
        return Err(rows::unread());
    }
    // `SELLER_ATTENTION_SEVERITY_RANK`
    let [critical, warning, info] = [3, 2, 1].map(Bind::Whole);
    let waiting = rows::all(db, WAITING, &[Bind::Text(account), critical, warning, info]).await?;
    let mut told = Vec::new();
    for connection in &waiting {
        let id = text(connection, "connection_id")?;
        let one = of_one(db, account, id, Default::default()).await;
        told.push(one.map_err(|stop| match stop {
            Stop::Failed(failed) => failed,
            Stop::Refused(_) => rows::unread(),
        })?);
    }
    Ok(told)
}

async fn of_one(
    db: &Pool,
    account: &str,
    id: &str,
    (order, reason): (String, String),
) -> Result<Value, Stop> {
    let ids = [id];
    let of = [Bind::Text(account), Bind::Texts(&ids)];
    let manual = rows::all(db, MANUAL, &of).await?;
    let health = rows::all(db, HEALTH, &of).await?;
    let health = health.first().map(Health::of).transpose()?;
    let answered = rows::all(db, ANSWERED, &of).await?;
    let [account, ids] = of;
    let page = [account, ids, Bind::Text(&order), Bind::Text(&reason)];
    let orders = rows::all(db, ORDERS, &page).await?;
    let orders = orders.first().ok_or_else(rows::unread)?;
    let connector = rows::all(db, CONNECTOR, &[account, ids]).await?;

    let run = answered.first().ok_or_else(rows::unread)?;
    let mut told = json!({
        "connectionId": id,
        "healthState": health.as_ref().map_or("unknown", |health| &health.state),
        "health": health.map_or(Ok(Vec::new()), |health| unanswered(health.reasons, &answered))?,
        "manual": manual.first().map(by_hand).transpose()?,
        "orders": waiting(orders)?,
        "connector": connector.first().map(work).transpose()?.flatten(),
    });
    if let Some(drift) = drifted(run)? {
        told["drift"] = drift;
    }
    Ok(told)
}

/// `orderCursor`: the order and the reason that were told last.
fn after(cursor: Option<&str>) -> Option<(String, String)> {
    let Some(cursor) = cursor.filter(|cursor| !cursor.is_empty()) else {
        return Some(Default::default());
    };
    let value = cursor::is_plain(cursor, 2048).then(|| cursor::read(cursor))??;
    let [order, reason] = value.as_array()?.as_slice() else {
        return None;
    };
    Some((order.as_str()?.to_owned(), reason.as_str()?.to_owned()))
}

/// `decodeChannelHealthSnapshot`, as much of it as is told.
#[derive(Debug)]
struct Health {
    state: String,
    reasons: Vec<Reason>,
    /// Of the policy its reasons were last judged by, and how often they were.
    revision: String,
    evaluated: i64,
    observed_at: Option<String>,
}

impl Health {
    fn of(row: &Row) -> Result<Self, Stop> {
        let snapshot = column(row, "snapshot")?;
        Self::read(snapshot).ok_or(Stop::Refused(STORED))
    }

    fn read(snapshot: &Value) -> Option<Self> {
        let reasons = Reason::list(&snapshot.get("reasons")?.to_string()).ok()?;
        let observed = snapshot.get("observedAt")?;
        let state = snapshot.get("state")?.as_str()?;
        let evaluated = snapshot.get("evaluationGeneration")?.as_f64()?;
        let evaluated = safe(evaluated).filter(|number| *number > 0)?;
        let revision = snapshot.get("policyRevision")?.as_str()?;
        let is_known = health::digest(revision)
            && STATES.contains(&state)
            && (observed.is_null() || observed.as_str().is_some_and(is_instant))
            && reasons.iter().all(|reason| {
                is_instant(&reason.opening.occurred_at) && is_instant(&reason.last_occurred_at)
            });
        is_known.then(|| Self {
            state: state.to_owned(),
            reasons,
            revision: revision.to_owned(),
            evaluated,
            observed_at: observed.as_str().map(str::to_owned),
        })
    }
}

/// `instant`: a second, or up to three digits more, and a zone.
fn is_instant(text: &str) -> bool {
    let shape = |text: &str, like: &str| {
        text.len() == like.len()
            && text
                .bytes()
                .zip(like.bytes())
                .all(|(byte, like)| match like {
                    b'0' => byte.is_ascii_digit(),
                    like => byte == like,
                })
    };
    let Some((second, rest)) = text.split_at_checked(19) else {
        return false;
    };
    let zone = rest.trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    let fraction = &rest[..rest.len() - zone.len()];
    shape(second, "0000-00-00T00:00:00")
        && ["", ".0", ".00", ".000"]
            .iter()
            .any(|like| shape(fraction, like))
        && ["Z", "+00:00", "-00:00"]
            .iter()
            .any(|like| shape(zone, like))
        && millis(text).is_ok()
}

/// The reasons that are open and that the seller has not answered. A difference on another channel is
/// none while nothing about it asks for the seller.
fn unanswered(reasons: Vec<Reason>, answered: &[Row]) -> Result<Vec<Value>, Failed> {
    let hides_drift = match answered.first() {
        Some(run) => column(run, "drift_visible")? == false,
        None => false,
    };
    let mut open = Vec::new();
    for reason in reasons {
        let mut is_told =
            reason.state != State::Closed && !(hides_drift && reason.reason_code == "drift");
        for row in answered {
            let is_same = column(row, "reason_code")? == reason.reason_code.as_str()
                && column(row, "fingerprint")? == reason.fingerprint.as_str()
                && count(row, "reason_generation")? == reason.generation;
            is_told &= !is_same;
        }
        if is_told {
            open.push(serde_json::to_value(reason).map_err(|_| rows::unread())?);
        }
    }
    Ok(open)
}

/// `readManualAttentionContributions`
fn by_hand(row: &Row) -> Result<Value, Failed> {
    let is_in = |name: &str, state: &str| Ok::<_, Failed>(column(row, name)? == state);
    let reason = if is_in("run_state", "application-unknown")? {
        "unknown"
    } else if is_in("clamp_state", "recovery")? {
        "recovery"
    } else {
        "ready"
    };
    Ok(json!({
        "connectionId": text(row, "connection_id")?,
        "reason": reason,
        "observedAt": at(row, "observed_at")?,
    }))
}

/// A time of a row, or none.
fn at(row: &Row, name: &str) -> Result<Option<String>, Failed> {
    let at = column(row, name)?.as_str();
    at.map(|at| iso(millis(at)?)).transpose()
}

/// `readOrderAttentionBatch`, of one connection
fn waiting(page: &Row) -> Result<Value, Failed> {
    let found = column(page, "items")?.as_array().ok_or_else(rows::unread)?;
    let items = found.iter().take(PAGE).map(|item| {
        let item = item.as_object().ok_or_else(rows::unread)?;
        Ok(json!({
            "externalOrderReference": text(item, "order_reference")?,
            "reason": text(item, "reason")?,
            "generation": count(item, "generation")?,
            "openedAt": at(item, "opened_at")?,
            "affectedLineCount": count(item, "affected_line_count")?,
        }))
    });
    let items: Vec<Value> = items.collect::<Result<_, Failed>>()?;
    let last = items.last().filter(|_| found.len() > PAGE);
    let next =
        last.map(|last| cursor::written(&json!([last["externalOrderReference"], last["reason"]])));
    let total = count(page, "total")?;
    Ok(json!({
        "items": items,
        "count": total.min(PAGE as i64),
        "hasMore": total > PAGE as i64,
        "nextCursor": next,
    }))
}

/// How many listings differ, where the last comparison left any, or the looks at eBay found any.
fn drifted(run: &Row) -> Result<Option<Value>, Failed> {
    let affected = column(run, "affected_count")?;
    if affected.is_null() {
        return Ok(None);
    }
    let (affected, most) = (whole(Some(affected))?, PAGE as i64);
    let mut told = json!({
        "affectedListingCount": affected.min(most),
        "hasMore": i32::from(affected > most),
    });
    if let Some(at) = at(run, "drift_observed_at")?.filter(|_| affected != 0) {
        told["observedAt"] = at.into();
    }
    Ok(Some(told))
}

/// `readConnectorAttentionContributions`: what the seller's connector does, or none where it never
/// had any work.
fn work(row: &Row) -> Result<Option<Value>, Stop> {
    let is = |name: &str| column(row, name)?.as_bool().ok_or_else(rows::unread);
    if !(is("export_work")? || is("pull_work")? || is("batch_work")?) {
        return Ok(None);
    }
    let mut unknown = Vec::new();
    for (kind, prefix, outcome, reasons) in [
        ("live-export", "export", "live-export-unknown", &EXPORT[..]),
        ("order-pull", "pull", "order-pull-unknown", &PULL[..]),
    ] {
        let named = |name: &str| column(row, &format!("{prefix}_{name}")).map(Value::as_str);
        if named("outcome_kind")? == Some(outcome) {
            let reason = named("reason")?.filter(|reason| reasons.contains(reason));
            unknown.push(json!({
                "kind": kind,
                "idSuffix": suffix(named("operation_id")?)?,
                "reason": reason.ok_or(Stop::Refused(ATTENTION))?,
                "at": at(row, &format!("{prefix}_terminal_at"))?,
            }));
        }
    }
    if column(row, "batch_state")? == "application-unknown" {
        unknown.push(json!({
            "kind": "staged-import-batch",
            "idSuffix": suffix(column(row, "batch_run_id")?.as_str())?,
            "reason": "application-unknown",
            "at": at(row, "batch_updated_at")?,
        }));
    }
    let activity = |prefix: &str| {
        let named = |name: &str| format!("{prefix}_{name}");
        Ok::<_, Failed>(json!({
            "lastSucceededAt": at(row, &named("last_succeeded_at"))?,
            "queued": count(row, &named("queued"))?,
            "inFlightSince": at(row, &named("in_flight_since"))?,
        }))
    };
    Ok(Some(json!({
        "signInNeeded": is("sign_in_needed")?,
        "unknownOutcomes": unknown,
        "activity": {
            "live-export": activity("export")?,
            "order-pull": activity("pull")?,
            "staged-import-batch": activity("batch")?,
        },
    })))
}

/// The end of an id, which is all that is told of it.
fn suffix(id: Option<&str>) -> Result<String, Stop> {
    let units: Vec<u16> = id.unwrap_or_default().encode_utf16().collect();
    let end = units.last_chunk::<4>().ok_or(Stop::Refused(ATTENTION))?;
    Ok(String::from_utf16_lossy(end))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-01T00:00:00.000Z";

    fn reason(code: &str, state: &str) -> Value {
        json!({
            "reasonCode": code,
            "generation": 2,
            "fingerprint": "a".repeat(64),
            "state": state,
            "consecutiveFailures": 3,
            "trailingFailures": 0,
            "opening": { "sourceWorkId": "b".repeat(64), "sourceAttempt": 1, "occurredAt": AT },
            "lastOccurredAt": AT,
        })
    }

    fn snapshot(reasons: &[Value]) -> Value {
        json!({
            "policyRevision": "c".repeat(64),
            "evaluationGeneration": 1,
            "state": "failing",
            "reasons": reasons,
            "observedAt": null,
        })
    }

    fn row(value: Value) -> Row {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn a_page_goes_on_after_an_order_and_a_reason() {
        let next = cursor::written(&json!(["ORDER-1", "backdated-sale"]));
        assert_eq!(after(None), Some(("".into(), "".into())));
        assert_eq!(after(Some("")), after(None));
        assert_eq!(
            after(Some(&next)),
            Some(("ORDER-1".into(), "backdated-sale".into()))
        );
        for value in [
            json!(["a"]),
            json!(["a", 1]),
            json!(["a", "b", "c"]),
            json!({ "a": 1 }),
        ] {
            assert_eq!(after(Some(&cursor::written(&value))), None, "{value}");
        }
        for text in ["nope", "a+b", &"a".repeat(2049)] {
            assert_eq!(after(Some(text)), None);
        }
    }

    #[test]
    fn a_time_has_a_zone_and_at_most_milliseconds() {
        for text in [AT, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00.1+01:00"] {
            assert!(is_instant(text), "{text}");
        }
        for text in [
            "",
            "2026-12-01",
            "2026-12-01T00:00:00",
            "2026-12-01T00:00:00.Z",
            "2026-12-01T00:00:00.0000Z",
            "2026-12-01T00:00:00+0100",
            "2026-13-01T00:00:00Z",
            "2026-12-01T00:00:00 Z",
        ] {
            assert!(!is_instant(text), "{text}");
        }
    }

    #[test]
    fn stored_health_is_read_whole_or_not_at_all() {
        let kept = snapshot(&[reason("drift", "failing")]);
        let read = Health::read(&kept).unwrap();
        assert_eq!((read.state.as_str(), read.reasons.len()), ("failing", 1));
        assert_eq!(
            serde_json::to_value(&read.reasons[0]).unwrap(),
            kept["reasons"][0]
        );
        for (at, value) in [
            ("/state", json!("well")),
            ("/policyRevision", json!("c")),
            ("/evaluationGeneration", json!(0)),
            ("/observedAt", json!("today")),
            ("/reasons/0/state", json!("open")),
            ("/reasons/0/lastOccurredAt", json!("2026-12-01")),
            ("/reasons/0/opening/occurredAt", json!("2026-12-01")),
            ("/reasons/0/opening", json!({})),
        ] {
            let mut spoiled = kept.clone();
            *spoiled.pointer_mut(at).unwrap() = value;
            assert!(Health::read(&spoiled).is_none(), "{at}");
        }
    }

    #[test]
    fn a_reason_is_told_until_the_seller_answered_it() {
        let told = |visible: Value, code: Value, generation: Value| {
            let reasons = [
                reason("drift", "failing"),
                reason("polling", "degraded"),
                reason("credential", "closed"),
            ];
            let health = Health::read(&snapshot(&reasons)).unwrap();
            let answered = row(json!({
                "drift_visible": visible,
                "reason_code": code,
                "reason_generation": generation,
                "fingerprint": "a".repeat(64),
            }));
            let told = unanswered(health.reasons, &[answered]).unwrap();
            let codes = told
                .iter()
                .map(|reason| reason["reasonCode"].as_str().unwrap());
            codes.collect::<Vec<_>>().join(",")
        };
        assert_eq!(told(json!(null), json!(null), json!(null)), "drift,polling");
        assert_eq!(told(json!(true), json!("polling"), json!("2")), "drift");
        assert_eq!(
            told(json!(true), json!("polling"), json!("1")),
            "drift,polling"
        );
        assert_eq!(told(json!(false), json!(null), json!(null)), "polling");
    }

    #[test]
    fn differences_are_counted_up_to_a_hundred() {
        for (affected, told) in [
            (json!(null), None),
            (
                json!(0),
                Some(json!({ "affectedListingCount": 0, "hasMore": 0 })),
            ),
            (
                json!(100),
                Some(json!({ "affectedListingCount": 100, "hasMore": 0, "observedAt": AT })),
            ),
            (
                json!(101),
                Some(json!({ "affectedListingCount": 100, "hasMore": 1, "observedAt": AT })),
            ),
        ] {
            let run = row(json!({ "affected_count": affected, "drift_observed_at": AT }));
            assert_eq!(drifted(&run).unwrap(), told);
        }
    }

    #[test]
    fn the_end_of_an_id_is_told() {
        assert_eq!(suffix(Some("cxp_abcd")), Ok("abcd".into()));
        for id in [None, Some(""), Some("abc")] {
            assert_eq!(suffix(id), Err(Stop::Refused(ATTENTION)));
        }
    }
}
