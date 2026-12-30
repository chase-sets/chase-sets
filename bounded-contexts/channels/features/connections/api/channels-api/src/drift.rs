//! Every listing of a connection the last comparison looked at, a page at a time:
//! `reconciliation/read-model/detail.ts`.

use crate::{Row, coded, column, cursor, digest, text, told, whole};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Value, json};

pub const DETAIL: &str = "WITH source AS (
          SELECT connection.provider_key,run.state,run.generation,run.revision,run.updated_at,
                 run.drift_generation->>'generation' AS drift_generation,
                 run.drift_generation->>'fingerprint' AS fingerprint,
                 run.drift_generation->'members' AS members
          FROM channel_connections AS connection
          LEFT JOIN channel_reconciliation_state AS run
            ON run.connection_id=connection.connection_id AND run.account_id=connection.account_id
          WHERE connection.account_id=$1 AND connection.connection_id=$2
        ), rows AS (
          (
            SELECT 'listing'::text AS row_kind,
                   channel_drift_detail_identity(item.channel_listing_id) AS row_identity,
                   item.channel_listing_id,item.classification,item.run_generation,
                   item.observed_fingerprint,item.expected_material_fingerprint,NULL::text AS finding_kind
            FROM channel_reconciliation_items AS item
            WHERE item.connection_id=$2 AND EXISTS (SELECT 1 FROM source)
              AND channel_drift_detail_identity(item.channel_listing_id) > $3
            ORDER BY row_identity LIMIT 51
          )
            UNION ALL
          (
            SELECT 'finding',channel_drift_detail_identity(finding_id),NULL,NULL,run_generation,NULL,NULL,kind
            FROM channel_reconciliation_findings
            WHERE connection_id=$2 AND open AND $4::boolean AND EXISTS (SELECT 1 FROM source)
              AND channel_drift_detail_identity(finding_id) > $5
            ORDER BY 2 LIMIT 51
          )
          ), page AS (
            SELECT * FROM rows
            ORDER BY row_kind,row_identity LIMIT 51
          ), detail AS (
          SELECT page.*,COALESCE(page.classification='foreign-edit'
                 AND page.observed_fingerprint ~ '^[a-f0-9]{64}$'
                 AND page.expected_material_fingerprint ~ '^[a-f0-9]{64}$'
                 AND (SELECT members FROM source) @> jsonb_build_array(jsonb_build_object(
                   'identity','listing:'||page.channel_listing_id,'kind','foreign-edit','settlement','open',
                   'observedFingerprint',page.observed_fingerprint,
                   'expectedFingerprint',page.expected_material_fingerprint)),false) AS actionable,
                 decision.revision,decision.accepted_observed_fingerprint,
                 decision.accepted_expected_material_fingerprint,decision.accepted_at_run_generation,
                 decision.repush_requested,decision.last_operation_id
          FROM page LEFT JOIN LATERAL (
            SELECT * FROM channel_drift_decisions
            WHERE connection_id=$2 AND channel_listing_id=page.channel_listing_id LIMIT 1
          ) AS decision ON true
          )
          SELECT source.*, COALESCE((SELECT jsonb_agg(detail ORDER BY row_kind,row_identity) FROM detail),'[]'::jsonb) AS detail_rows
          FROM source";

const PAGE: usize = 50;

fn is_digest(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// `Cursor`
#[derive(Debug, Eq, PartialEq)]
struct Cursor {
    scope: String,
    basis: String,
    is_finding: bool,
    identity: String,
}

impl Cursor {
    fn text(&self) -> String {
        cursor::written(&json!({
            "scope": self.scope,
            "basis": self.basis,
            "kind": if self.is_finding { "finding" } else { "listing" },
            "identity": self.identity,
        }))
    }

    /// `decodeCursor`
    fn read(text: &str) -> Option<Self> {
        let value = cursor::read(text).filter(|_| cursor::is_plain(text, 512))?;
        let row = cursor::members(&value, &["scope", "basis", "kind", "identity"])?;
        let digest = |name: &str| {
            let digest = row[name].as_str().filter(|text| is_digest(text));
            digest.map(str::to_owned)
        };
        Some(Self {
            scope: digest("scope")?,
            basis: digest("basis")?,
            is_finding: match row["kind"].as_str()? {
                "finding" => true,
                "listing" => false,
                _ => return None,
            },
            identity: digest("identity")?,
        })
    }
}

/// `GET /connections/{connectionId}/drift`
pub async fn detail(db: &Pool, account: &str, id: &str, query: &Query) -> Answer {
    if query.names().any(|name| name != "cursor") || query.all("cursor").count() > 1 {
        return coded(StatusCode::BAD_REQUEST, "invalid-command");
    }
    let told = read(db, account, id, query.get("cursor")).await;
    told.unwrap_or_else(|_| {
        let body = json!({ "kind": "unavailable" });
        Answer::new(StatusCode::SERVICE_UNAVAILABLE, body)
    })
}

fn only(kind: &str) -> Answer {
    Answer::ok(json!({ "kind": kind }))
}

async fn read(db: &Pool, account: &str, id: &str, given: Option<&str>) -> Result<Answer, Failed> {
    let cursor = given.and_then(Cursor::read);
    let from = |is_finding| match &cursor {
        Some(cursor) if cursor.is_finding == is_finding => cursor.identity.as_str(),
        _ => "",
    };
    let is_on_listings = cursor.as_ref().is_some_and(|cursor| !cursor.is_finding);
    let binds = [
        Bind::Text(account),
        Bind::Text(id),
        Bind::Text(from(false)),
        Bind::Flag(!is_on_listings),
        Bind::Text(from(true)),
    ];
    let found = rows::all(db, DETAIL, &binds).await?;
    let Some(run) = found.first() else {
        let body = json!({ "kind": "not-found" });
        return Ok(Answer::new(StatusCode::NOT_FOUND, body));
    };
    let scope = digest(&json!([account, id]));
    if given.is_some() && cursor.as_ref().is_none_or(|cursor| cursor.scope != scope) {
        return Ok(only("stale-page"));
    }
    if column(run, "state")?.is_null() || whole(run.get("generation"))? == 0 {
        let kind = if cursor.is_some() {
            "stale-page"
        } else {
            "not-yet-observed"
        };
        return Ok(only(kind));
    }
    let basis = basis(run)?;
    if cursor.is_some_and(|cursor| cursor.basis != basis) {
        return Ok(only("stale-page"));
    }
    loaded(run, id, scope, basis).map(Answer::ok)
}

fn basis(run: &Row) -> Result<String, Failed> {
    let names = [
        "generation",
        "revision",
        "updated_at",
        "drift_generation",
        "fingerprint",
    ];
    let told: Vec<Value> = names
        .iter()
        .map(|name| told(run, name))
        .collect::<Result<_, _>>()?;
    Ok(digest(&told.into()))
}

fn loaded(run: &Row, id: &str, scope: String, basis: String) -> Result<Value, Failed> {
    let found = column(run, "detail_rows")?.as_array();
    let found = found.ok_or_else(rows::unread)?;
    let page = &found[..found.len().min(PAGE)];
    let told_rows = page.iter().map(|row| {
        let row = row.as_object().ok_or_else(rows::unread)?;
        told_of(row, id)
    });
    let told_rows: Vec<Value> = told_rows.collect::<Result<_, _>>()?;
    let next = match told_rows.last().filter(|_| found.len() > PAGE) {
        None => None,
        Some(last) => {
            let identity = last["rowIdentity"].as_str().ok_or_else(rows::unread)?;
            let cursor = Cursor {
                scope,
                basis: basis.clone(),
                is_finding: last["rowKind"] == "finding",
                identity: identity.to_owned(),
            };
            Some(cursor.text())
        }
    };
    let is_tcgplayer = text(run, "provider_key")? == "tcgplayer";
    Ok(json!({
        "kind": "loaded",
        "salesCoverage": if is_tcgplayer { "unverified" } else { "complete" },
        "basis": basis,
        "runState": told(run, "state")?,
        "observedAt": told(run, "updated_at")?,
        "rows": told_rows,
        "hasMore": i32::from(next.is_some()),
        "cursor": next,
    }))
}

fn told_of(row: &Row, id: &str) -> Result<Value, Failed> {
    let generation = whole(row.get("run_generation"))?;
    if text(row, "row_kind")? == "finding" {
        let kind = column(row, "finding_kind")?.as_str();
        let known = kind.filter(|kind| matches!(*kind, "stale-snapshot" | "persistent-sale-gap"));
        return Ok(json!({
            "rowKind": "finding",
            "rowIdentity": told(row, "row_identity")?,
            "flag": known.unwrap_or("unmapped"),
            "runGeneration": generation,
        }));
    }
    let listing = told(row, "channel_listing_id")?;
    let given = |name: &str| column(row, name).map(|value| value.as_str().unwrap_or_default());
    let observed = given("accepted_observed_fingerprint")?;
    let expected = given("accepted_expected_material_fingerprint")?;
    let accepted = match observed.is_empty() || expected.is_empty() {
        true => Value::Null,
        false => json!({
            "observedFingerprint": observed,
            "expectedMaterialFingerprint": expected,
            "acceptedAtRunGeneration": whole(row.get("accepted_at_run_generation"))?,
        }),
    };
    Ok(json!({
        "rowKind": "listing",
        "rowIdentity": told(row, "row_identity")?,
        "channelListingId": listing,
        "classification": told(row, "classification")?,
        "actionable": told(row, "actionable")?,
        "runGeneration": generation,
        "observedFingerprint": told(row, "observed_fingerprint")?,
        "expectedMaterialFingerprint": told(row, "expected_material_fingerprint")?,
        "decision": {
            "connectionId": id,
            "channelListingId": listing,
            "revision": whole(row.get("revision"))?,
            "accepted": accepted,
            "repushRequested": column(row, "repush_requested")?.as_bool().unwrap_or(false),
            "operationId": told(row, "last_operation_id")?,
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cursor() -> Cursor {
        Cursor {
            scope: "a".repeat(64),
            basis: "b".repeat(64),
            is_finding: true,
            identity: "0".repeat(64),
        }
    }

    #[test]
    fn a_cursor_names_a_comparison_and_a_row_of_it() {
        let text = cursor().text();
        assert_eq!(Cursor::read(&text), Some(cursor()));
        let listing = Cursor {
            is_finding: false,
            ..cursor()
        };
        assert_eq!(Cursor::read(&listing.text()), Some(listing));
        for refused in [
            String::new(),
            format!("{text}="),
            Cursor {
                scope: "A".repeat(64),
                ..cursor()
            }
            .text(),
            Cursor {
                identity: "0".repeat(63),
                ..cursor()
            }
            .text(),
            cursor::written(&json!({ "scope": "a".repeat(64) })),
            cursor::written(&json!([])),
        ] {
            assert_eq!(Cursor::read(&refused), None, "{refused}");
        }
    }

    /// `createHash("sha256").update(JSON.stringify(["acc_1", "chn_1"])).digest("hex")`
    #[test]
    fn a_connection_has_the_scope_the_typescript_gives_it() {
        let scope = "10d67c290d0d7b295b482334dc82a1c96782059d27c1d4cc6820bd60040b7912";
        assert_eq!(digest(&json!(["acc_1", "chn_1"])), scope);
    }

    fn listing() -> Row {
        let row = json!({
            "row_kind": "listing",
            "row_identity": "0",
            "channel_listing_id": "chl_1",
            "classification": "foreign-edit",
            "actionable": true,
            "run_generation": 4,
            "observed_fingerprint": "a",
            "expected_material_fingerprint": "b",
            "finding_kind": null,
            "revision": null,
            "accepted_observed_fingerprint": null,
            "accepted_expected_material_fingerprint": null,
            "accepted_at_run_generation": null,
            "repush_requested": null,
            "last_operation_id": null,
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn a_listing_without_an_answer_has_none() {
        let told = told_of(&listing(), "chn_1").unwrap();
        assert_eq!(told["runGeneration"], 4);
        let decision = json!({
            "connectionId": "chn_1",
            "channelListingId": "chl_1",
            "revision": 0,
            "accepted": null,
            "repushRequested": false,
            "operationId": null,
        });
        assert_eq!(told["decision"], decision);
        let mut answered = listing();
        answered["accepted_observed_fingerprint"] = json!("a");
        answered["accepted_expected_material_fingerprint"] = json!("b");
        answered["accepted_at_run_generation"] = json!(3);
        let told = told_of(&answered, "chn_1").unwrap();
        assert_eq!(told["decision"]["accepted"]["acceptedAtRunGeneration"], 3);
    }

    #[test]
    fn a_finding_is_told_by_the_kinds_there_are() {
        for (kind, flag) in [
            (json!("stale-snapshot"), "stale-snapshot"),
            (json!("persistent-sale-gap"), "persistent-sale-gap"),
            (json!("else"), "unmapped"),
            (json!(null), "unmapped"),
        ] {
            let mut row = listing();
            row["row_kind"] = json!("finding");
            row["finding_kind"] = kind;
            assert_eq!(told_of(&row, "chn_1").unwrap()["flag"], flag);
        }
    }
}
