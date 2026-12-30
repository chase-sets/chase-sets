//! The sign-ins: `features/sessions/api/route.ts` and `features/sessions/read-model/queries.ts`.

use crate::FORBIDDEN;
use chase_sets_api_mounts::{
    Acting, Answer, Caller, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const NOT_FOUND: &str = "Session not found.";

/// A sign-in past its end lets nobody in, whether or not Auth has recorded that it ended. The
/// database's clock says so, for the filter, the total and the page alike.
macro_rules! status {
    () => {
        "CASE WHEN sessions.status = 'active' AND sessions.expires_at <= now() \
            THEN 'expired' ELSE sessions.status END"
    };
}

pub const COLUMNS: &str = concat!(
    "sessions.session_id, sessions.user_id, users.display_name AS user_display_name, \
        users.primary_email AS user_primary_email, sessions.account_id, \
        accounts.display_name AS account_display_name, accounts.name AS account_name, \
        sessions.available_account_ids, sessions.authentication_method, ",
    status!(),
    " AS status, sessions.expires_at, sessions.started_at, sessions.updated_at"
);
const FROM: &str = "identity_sessions AS sessions \
    LEFT JOIN auth_identity_users AS users ON users.user_id = sessions.user_id \
    LEFT JOIN auth_identity_accounts AS accounts ON accounts.account_id = sessions.account_id";
const SEARCHED: [&str; 8] = [
    "sessions.session_id",
    "sessions.user_id",
    "users.display_name",
    "users.primary_email",
    "sessions.account_id",
    "accounts.display_name",
    "accounts.name",
    "sessions.authentication_method",
];

/// The user whose sign-ins a caller is told of, or None for everybody's.
pub fn whose<'a>(caller: &'a Caller, acting: &Acting) -> Option<&'a str> {
    (!acting.is_platform_admin()).then_some(&caller.user_id)
}

/// `GET /sessions`. Only who is told of everybody can search.
pub async fn all(db: &Pool, whose: Option<&str>, query: &Query) -> Result<Answer, Failed> {
    let (filter, values) = filter(whose, query);
    let mut binds: Vec<Bind<'_>> = values.iter().map(|value| Bind::Text(value)).collect();
    let count = format!("SELECT COUNT(*) AS count FROM {FROM}{filter}");
    let total = counted(&rows::all(db, &count, &binds).await?)?;
    let at = binds.len();
    binds.push(Bind::Whole(held(query.decoded("limit"), 50, 1, 500)));
    binds.push(Bind::Whole(held(query.decoded("offset"), 0, 0, 10_000)));
    let list = format!(
        "SELECT {COLUMNS} FROM {FROM}{filter} ORDER BY sessions.updated_at DESC LIMIT ${} OFFSET ${}",
        at + 1,
        at + 2
    );
    let items = rows::all(db, &list, &binds).await?;
    let count = items.len();
    Ok(Answer::ok(
        json!({ "items": items, "total": total, "count": count }),
    ))
}

/// `GET /sessions/{id}`
pub async fn one(db: &Pool, whose: Option<&str>, id: &str) -> Result<Answer, Failed> {
    let found = found(db, whose, id).await?;
    Ok(found.map_or_else(|refused| refused, |row| Answer::ok(Value::Object(row))))
}

/// The sign-in a request names, or what is said instead: one that is somebody else's is refused, and one nobody
/// has is not there.
pub async fn found(
    db: &Pool,
    whose: Option<&str>,
    id: &str,
) -> Result<Result<Map<String, Value>, Answer>, Failed> {
    let sql = format!("SELECT {COLUMNS} FROM {FROM} WHERE sessions.session_id = $1");
    let row = rows::all(db, &sql, &[Bind::Text(id)]).await?.pop();
    let missing = || Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND);
    Ok(row.ok_or_else(missing).and_then(|row| theirs(whose, row)))
}

fn theirs(whose: Option<&str>, row: Map<String, Value>) -> Result<Map<String, Value>, Answer> {
    let of = row.get("user_id").and_then(Value::as_str);
    let is_theirs = whose.is_none_or(|user| of == Some(user));
    let refused = || Answer::error(StatusCode::FORBIDDEN, "authorization_forbidden", FORBIDDEN);
    is_theirs.then_some(row).ok_or_else(refused)
}

/// What holds a list to its rows, and the texts it binds. An empty text asks for nothing.
fn filter(whose: Option<&str>, query: &Query) -> (String, Vec<String>) {
    let asked = |name: &str| query.decoded(name).filter(|value| !value.is_empty());
    let mut conditions: Vec<String> = Vec::new();
    let mut values: Vec<String> = Vec::new();
    if let Some(user) = whose {
        values.push(user.into());
        conditions.push("sessions.user_id = $1".into());
    }
    if let Some(status) = asked("status") {
        values.push(status.into());
        conditions.push(format!(concat!(status!(), " = ${}"), values.len()));
    }
    if let Some(search) = asked("search").filter(|_| whose.is_none()) {
        values.push(format!("%{}%", escaped(search)));
        let at = values.len();
        let columns = SEARCHED.map(|column| format!(r"{column} ILIKE ${at} ESCAPE '\'"));
        conditions.push(format!("({})", columns.join(" OR ")));
    }
    let filter = match conditions.is_empty() {
        true => String::new(),
        false => format!(" WHERE {}", conditions.join(" AND ")),
    };
    (filter, values)
}

/// A count, which PostgreSQL answers as a `bigint` and node-postgres as text.
fn counted(rows: &[Map<String, Value>]) -> Result<i64, Failed> {
    let count = rows.first().and_then(|row| row.get("count"));
    let count = count.and_then(|count| match count {
        Value::String(text) => text.parse().ok(),
        count => count.as_i64(),
    });
    count.ok_or_else(rows::unread)
}

/// A page's number: what is no number, 0 or endless is as if nobody had named one.
fn held(asked: Option<&str>, usual: i64, least: i64, most: i64) -> i64 {
    let number = asked.map_or(f64::NAN, coerce::number_of);
    if number == 0.0 || !number.is_finite() {
        return usual;
    }
    (number as i64).clamp(least, most)
}

/// `escapeLikePattern`
fn escaped(search: &str) -> String {
    let mut out = String::with_capacity(search.len());
    for letter in search.chars() {
        if matches!(letter, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(letter);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whose_sign_ins_a_caller_is_told_of() {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec![],
        };
        for (role, session, told) in [
            ("platform-admin", Some("ses_1"), None),
            ("platform-admin", None, Some("usr_1")),
            ("Platform-Admin", Some("ses_1"), Some("usr_1")),
            ("owner", Some("ses_1"), Some("usr_1")),
            ("owner", None, Some("usr_1")),
            ("", Some("ses_1"), Some("usr_1")),
        ] {
            let acting = Acting {
                membership_id: "mbr_1".into(),
                role_key: role.into(),
                session_id: session.map(str::to_owned),
                grant_id: None,
                signed_in_at: None,
            };
            assert_eq!(whose(&caller, &acting), told, "{role} {session:?}");
        }
    }

    #[test]
    fn a_list_is_held_to_a_user_whatever_they_ask_for() {
        let asked = Query::parse(Some("search=50%25_&status=expired&user_id=usr_2"));
        let (own, values) = filter(Some("usr_1"), &asked);
        assert_eq!(values, ["usr_1", "expired"]);
        let status = status!();
        assert_eq!(
            own,
            format!(" WHERE sessions.user_id = $1 AND {status} = $2")
        );
        let (every, values) = filter(None, &asked);
        assert_eq!(values, ["expired", r"%50\%\_%"]);
        assert!(every.starts_with(&format!(
            " WHERE {status} = $1 AND (sessions.session_id ILIKE $2"
        )));
        assert_eq!(every.matches(r"ILIKE $2 ESCAPE '\'").count(), 8);
        let empty = Query::parse(Some("search=&status="));
        assert_eq!(filter(None, &empty), (String::new(), vec![]));
        assert_eq!(filter(Some("usr_1"), &empty).1, ["usr_1"]);
    }

    #[test]
    fn somebody_else_s_sign_in_is_refused() {
        let row = || {
            let row = json!({ "session_id": "ses_2", "user_id": "usr_2" });
            row.as_object().cloned().unwrap()
        };
        assert_eq!(theirs(None, row()), Ok(row()));
        assert_eq!(theirs(Some("usr_2"), row()), Ok(row()));
        for refused in [theirs(Some("usr_1"), row()), theirs(Some(""), Map::new())] {
            let refused = refused.unwrap_err();
            assert_eq!(refused.status, StatusCode::FORBIDDEN);
            assert_eq!(
                refused.body.to_string(),
                r#"{"error":{"code":"authorization_forbidden","message":"Forbidden."}}"#
            );
        }
    }

    #[test]
    fn a_page_is_held_within_its_bounds() {
        for (asked, limit, offset) in [
            (None, 50, 0),
            (Some(""), 50, 0),
            (Some("0"), 50, 0),
            (Some("ten"), 50, 0),
            (Some("-Infinity"), 50, 0),
            (Some("0.5"), 1, 0),
            (Some("-3"), 1, 0),
            (Some("2.9"), 2, 2),
            (Some(" 1e3 "), 500, 1_000),
            (Some("1e30"), 500, 10_000),
        ] {
            assert_eq!(held(asked, 50, 1, 500), limit, "{asked:?}");
            assert_eq!(held(asked, 0, 0, 10_000), offset, "{asked:?}");
        }
    }
}
