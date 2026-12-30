//! The invitations of the dashboard, one page at a time: `listCsatAdminQueue` of
//! `csat/read-model/queries.ts`.

use crate::{Binds, Row, dashboard::Filters, refused};
use base64::{
    Engine as _,
    alphabet::URL_SAFE,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{js, time};
use serde_json::{Value, json};

/// `Buffer` writes no padding, and reads a last character with bits that stand for nothing.
const BASE64: GeneralPurpose = GeneralPurpose::new(
    &URL_SAFE,
    GeneralPurposeConfig::new()
        .with_encode_padding(false)
        .with_decode_padding_mode(DecodePaddingMode::RequireNone)
        .with_decode_allow_trailing_bits(true),
);

pub fn encoded(value: &Value) -> String {
    BASE64.encode(js::stringify(value))
}

/// The JSON of a cursor. `Buffer` reads up to the first padding, in either alphabet, and passes over
/// every other character and over a last one that is alone.
pub fn decoded(text: &str) -> Option<Value> {
    let text = text.split('=').next().unwrap_or_default();
    let known = text.chars().filter_map(|each| match each {
        '+' => Some('-'),
        '/' => Some('_'),
        '-' | '_' => Some(each),
        _ => each.is_ascii_alphanumeric().then_some(each),
    });
    let mut known: String = known.collect();
    if known.len() % 4 == 1 {
        known.pop();
    }
    let bytes = BASE64.decode(known).ok()?;
    serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()
}

/// The invitation a page begins beside: when it became eligible, as the database writes it, and its
/// identity.
#[derive(Debug, Eq, PartialEq)]
pub struct Cursor(String, String);

impl Cursor {
    pub fn asked(query: &Query) -> Result<Option<Self>, Answer> {
        let Some(cursor) = query.get("cursor").filter(|cursor| !cursor.is_empty()) else {
            return Ok(None);
        };
        let refusal = || refused("cursor-invalid", "Invalid CSAT queue cursor.");
        Self::read(cursor).map(Some).ok_or_else(refusal)
    }

    pub fn read(cursor: &str) -> Option<Self> {
        let cursor = decoded(cursor)?;
        let text = |name: &str| cursor.get(name)?.as_str().map(str::to_owned);
        let is_known = cursor.get("version")?.as_f64() == Some(1.0);
        let read = Self(text("eligibleAt")?, text("invitationId")?);
        is_known.then_some(read)
    }

    fn told(row: &Row) -> Value {
        let cursor = json!({
            "version": 1,
            "eligibleAt": row.get("eligible_at"),
            "invitationId": row.get("invitation_id"),
        });
        encoded(&cursor).into()
    }
}

/// Which invitations a caller asks for.
pub struct Asked<'a> {
    pub filters: &'a Filters<'a>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub after: Option<Cursor>,
    pub is_back: bool,
    pub limit: i64,
}

impl Asked<'_> {
    pub async fn read(&self, db: &Pool) -> Result<Value, Failed> {
        let filters = self.filters;
        let [from, to] = [self.from, self.to].map(|at| at.and_then(time::iso));
        let ratings = filters.ratings.iter().flatten();
        let ratings: Vec<_> = ratings.map(|rating| format!("{rating:.0}")).collect();
        let ratings: Vec<_> = ratings.iter().map(String::as_str).collect();
        let mut binds = Binds::default();
        let mut only = Vec::new();
        for (at, bound) in [(&from, ">="), (&to, "<")] {
            if let Some(at) = at {
                let at = binds.add(Bind::Text(at));
                only.push(format!("i.eligible_at {bound} {at}::timestamptz"));
            }
        }
        if let Some(survey) = filters.survey {
            let columns = ["survey_kind", "survey_version", "question_version"];
            for (column, part) in columns.into_iter().zip(survey.parts()) {
                let part = binds.add(Bind::Text(part));
                only.push(format!("i.{column} = {part}"));
            }
        }
        for (column, wanted, list) in [
            ("i.outcome_code", filters.outcomes.as_ref(), "text[]"),
            ("i.subject_kind", filters.roles.as_ref(), "text[]"),
            ("i.state", filters.states.as_ref(), "text[]"),
            ("f.rating", Some(&ratings), "text[]::smallint[]"),
        ] {
            if let Some(wanted) = wanted.filter(|wanted| !wanted.is_empty()) {
                let wanted = binds.add(Bind::Texts(wanted));
                only.push(format!("{column} = ANY({wanted}::{list})"));
            }
        }
        match filters.consent {
            Some("granted") => only.push("i.follow_up_consent IS TRUE".into()),
            Some("not-granted") => only.push("i.follow_up_consent IS NOT TRUE".into()),
            _ => {}
        }
        let (order, beyond) = if self.is_back {
            ("ASC", ">")
        } else {
            ("DESC", "<")
        };
        if let Some(Cursor(at, invitation)) = &self.after {
            let [at, invitation] = [at, invitation].map(|part| binds.add(Bind::Text(part)));
            only.push(format!(
                "(i.eligible_at, i.invitation_id) {beyond} ({at}::timestamptz, {invitation})"
            ));
        }
        let only = if only.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", only.join(" AND "))
        };
        // One more than are told, to see whether there are more.
        let limit = binds.add(Bind::Whole(self.limit + 1));
        let sql = format!(
            "SELECT i.invitation_id, i.state, i.survey_kind, i.survey_version, i.question_version, \
                i.outcome_code, i.subject_kind, i.eligible_at::text AS eligible_at, \
                i.issued_at::text AS issued_at, i.presented_at::text AS presented_at, \
                i.submitted_at::text AS submitted_at, i.dismissed_at::text AS dismissed_at, \
                i.expired_at::text AS expired_at, i.follow_up_consent, f.rating \
             FROM customer_feedback_csat_invitations i \
             LEFT JOIN customer_feedback_csat_analytics_facts f ON f.invitation_id = i.invitation_id \
             {only} ORDER BY i.eligible_at {order}, i.invitation_id {order} LIMIT {limit}"
        );
        Ok(self.told(rows::all(db, &sql, &binds.0).await?))
    }

    fn told(&self, mut rows: Vec<Row>) -> Value {
        let limit = self.limit as usize;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        if self.is_back {
            rows.reverse();
        }
        let next = rows.last().filter(|_| has_more).map(Cursor::told);
        let previous = rows.first().filter(|_| self.after.is_some());
        json!({
            "items": rows.iter().map(item).collect::<Vec<_>>(),
            "nextCursor": next,
            "previousCursor": previous.map(Cursor::told),
            "limit": limit,
        })
    }
}

fn item(row: &Row) -> Value {
    json!({
        "invitationId": row.get("invitation_id"),
        "state": row.get("state"),
        "surveyVersion": {
            "surveyKind": row.get("survey_kind"),
            "surveyVersion": row.get("survey_version"),
            "questionVersion": row.get("question_version"),
        },
        "outcomeCode": row.get("outcome_code"),
        "customerRole": row.get("subject_kind"),
        "eligibleAt": row.get("eligible_at"),
        "issuedAt": row.get("issued_at"),
        "presentedAt": row.get("presented_at"),
        "submittedAt": row.get("submitted_at"),
        "dismissedAt": row.get("dismissed_at"),
        "expiredAt": row.get("expired_at"),
        "rating": row.get("rating"),
        "followUpConsent": row.get("follow_up_consent"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const CURSOR: &str = "eyJ2ZXJzaW9uIjoxLCJlbGlnaWJsZUF0IjoiYSIsImludml0YXRpb25JZCI6ImIifQ";

    /// What is read is what Node 24 reads of the same text.
    #[test]
    fn a_cursor_is_read_as_buffer_reads_it() {
        let cursor = json!({ "version": 1, "eligibleAt": "a", "invitationId": "b" });
        assert_eq!(encoded(&cursor), CURSOR);
        assert_eq!(decoded(CURSOR), Some(cursor.clone()));
        assert_eq!(decoded(&format!("{CURSOR}==ignored")), Some(cursor.clone()));
        let spread = CURSOR.replace("ZX", "Z \n.\u{e9}X");
        assert_eq!(decoded(&spread), Some(cursor));
        assert_eq!(decoded("Ij8_Pz8-Ig"), Some("????>".into()));
        assert_eq!(decoded("Ij8/Pz8+Ig"), Some("????>".into()));
        // The last two characters are of one byte, whose spare bits say nothing. A third is alone.
        assert_eq!(decoded("MTI"), Some(12.into()));
        assert_eq!(decoded("MTJ"), Some(12.into()));
        assert_eq!(decoded("MTIzM"), Some(123.into()));
        assert_eq!(decoded("Iv8i"), Some("\u{fffd}".into()));
        for none in ["", "=", "M", "e30x", "77u_MQ"] {
            assert_eq!(decoded(none), None, "{none}");
        }
    }

    #[test]
    fn a_cursor_of_another_kind_is_refused() {
        let asked = |value: &Value| {
            let query = format!("cursor={}", encoded(value));
            Cursor::asked(&Query::parse(Some(&query)))
        };
        let whole = json!({ "version": 1.0, "eligibleAt": "a", "invitationId": "", "more": 1 });
        assert_eq!(asked(&whole), Ok(Some(Cursor("a".into(), String::new()))));
        for value in [
            json!(null),
            json!([1]),
            json!({ "eligibleAt": "a", "invitationId": "b" }),
            json!({ "version": "1", "eligibleAt": "a", "invitationId": "b" }),
            json!({ "version": 2, "eligibleAt": "a", "invitationId": "b" }),
            json!({ "version": 1, "eligibleAt": 1, "invitationId": "b" }),
            json!({ "version": 1, "eligibleAt": "a" }),
        ] {
            let refusal = asked(&value).unwrap_err();
            assert_eq!(refusal.body["error"]["reason"], "cursor-invalid", "{value}");
        }
        assert_eq!(Cursor::asked(&Query::parse(Some("cursor="))), Ok(None));
        assert_eq!(Cursor::asked(&Query::parse(None)), Ok(None));
    }

    /// The identities a page tells, and those its cursors stand for.
    fn page(is_back: bool, after: bool, rows: &[&str]) -> (Vec<String>, [Option<String>; 2]) {
        let query = Query::default();
        let asked = Asked {
            filters: &Filters::read(&query),
            from: None,
            to: None,
            after: after.then(|| Cursor("a".into(), "b".into())),
            is_back,
            limit: 2,
        };
        let row = |id: &&str| {
            let row = json!({ "invitation_id": id, "eligible_at": "2026-12-01 10:00:00+00" });
            row.as_object().unwrap().clone()
        };
        let told = asked.told(rows.iter().map(row).collect());
        let text = |value: &Value| value.as_str().unwrap().to_owned();
        let items = told["items"].as_array().unwrap().iter();
        let cursor = |name: &str| {
            let cursor = decoded(told[name].as_str()?).unwrap();
            assert_eq!(cursor["eligibleAt"], "2026-12-01 10:00:00+00");
            Some(text(&cursor["invitationId"]))
        };
        (
            items.map(|item| text(&item["invitationId"])).collect(),
            [cursor("nextCursor"), cursor("previousCursor")],
        )
    }

    #[test]
    fn a_page_is_told_newest_first_with_the_way_on_and_back() {
        let some = |id: &str| Some(id.to_owned());
        for (is_back, after, rows, items, cursors) in [
            (false, false, &[][..], &[][..], [None, None]),
            (false, false, &["c", "b"], &["c", "b"], [None, None]),
            (
                false,
                false,
                &["c", "b", "a"],
                &["c", "b"],
                [some("b"), None],
            ),
            (false, true, &["b", "a"], &["b", "a"], [None, some("b")]),
            (
                true,
                true,
                &["d", "e", "f"],
                &["e", "d"],
                [some("d"), some("e")],
            ),
            (true, true, &["d"], &["d"], [None, some("d")]),
            (true, true, &[], &[], [None, None]),
        ] {
            let items: Vec<_> = items.iter().map(|item| item.to_string()).collect();
            assert_eq!(page(is_back, after, rows), (items, cursors), "{rows:?}");
        }
    }
}
