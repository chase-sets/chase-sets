//! Who has access, and what of it needs somebody: `access-hub/api/route.ts`, its `runtime.ts` and
//! `access-hub/read-model/queries.ts`.

use crate::{
    Row, accounts,
    api_keys::KEYS,
    counted,
    invitations::INVITATIONS,
    memberships::{self, MEMBERSHIPS, current},
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashSet;

/// `attentionLimit`
pub const ATTENTION: i64 = 25;
/// `ACCOUNT_ACCESS_HUB_PAGE_SIZE`
pub const PAGE: i64 = 50;
/// `ACCOUNT_ACCESS_HUB_AUDIT_LIMIT`
pub const AUDIT: i64 = 100;
/// `MAX_FOCUS_ID_LENGTH`
pub const LONGEST_ID: usize = 128;

/// What an account's page shows of a user: not the ids of their ways to sign in.
pub const PERSON: &str = "users.user_id, users.display_name, users.given_name, users.family_name, \
    users.primary_email, users.status, users.contact_methods, users.auth_methods, users.updated_at";
/// What is shown of an event. What it says is never read, since that may be what proves a key or an
/// invitation.
pub const EVENT: &str = "event_id, stream_id, event_type, performed_by_user_id, recorded_at";

/// Active keys that were made or made anew 76 days ago or more: two weeks before they are due.
const DUE: &str = "WITH last_rotations AS ( \
        SELECT stream_id, MAX(recorded_at) AS last_rotated_at FROM event_store_events \
        WHERE stream_context_name = 'identity' \
            AND event_type IN ('identity.api-key.created', 'identity.api-key.rotated') \
        GROUP BY stream_id \
    ) \
    SELECT DISTINCT ON (api_keys.api_key_id, memberships.account_id) \
        api_keys.api_key_id, api_keys.user_id, users.display_name AS user_display_name, \
        users.primary_email AS user_primary_email, api_keys.name, api_keys.key_prefix, api_keys.status, \
        api_keys.last_used_at, api_keys.updated_at, memberships.account_id, \
        accounts.display_name AS account_display_name, \
        COALESCE(last_rotations.last_rotated_at, api_keys.updated_at) AS last_rotated_at, \
        COALESCE(last_rotations.last_rotated_at, api_keys.updated_at) + INTERVAL '90 days' AS rotation_due_at \
    FROM identity_api_keys AS api_keys \
    INNER JOIN identity_memberships AS memberships \
        ON memberships.user_id = api_keys.user_id AND memberships.status = 'active' \
    INNER JOIN identity_accounts AS accounts ON accounts.account_id = memberships.account_id \
    LEFT JOIN identity_users AS users ON users.user_id = api_keys.user_id \
    LEFT JOIN last_rotations ON last_rotations.stream_id = 'identity.api-key-' || api_keys.api_key_id \
    WHERE api_keys.status = 'active' \
        AND COALESCE(last_rotations.last_rotated_at, api_keys.updated_at) \
            <= $2::timestamptz - INTERVAL '1824 hours'";

/// The first rows of a statement that need somebody, in every account or in `only` one. Its first
/// parameter is how many, and `at` its second if it has one.
async fn attention(
    db: &Pool,
    sql: &str,
    at: Option<&str>,
    (column, only): (&str, Option<&str>),
    order: &str,
) -> Result<Vec<Row>, Failed> {
    let mut binds = vec![Bind::Whole(ATTENTION)];
    binds.extend(at.map(Bind::Text));
    let mut scope = String::new();
    if let Some(account) = only {
        binds.push(Bind::Text(account));
        scope = format!(" AND {column} = ${}", binds.len());
    }
    let sql = format!("{sql}{scope} ORDER BY {order} LIMIT $1");
    rows::all(db, &sql, &binds).await
}

/// `GET /access-hub`: an administrator's of every account, and anybody else's of their own.
pub async fn home(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    query: &Query,
) -> Result<Answer, Failed> {
    let only = (!is_admin).then_some(caller.account_id.as_str());
    let (accounts, total) = searched(db, only, query.decoded("search")).await?;
    let (mut invitations, mut memberships, mut keys) = (vec![], vec![], vec![]);
    if caller.may("memberships.manage") {
        let sql = INVITATIONS.with("invitations.status = 'pending'");
        let of = ("invitations.account_id", only);
        invitations = attention(db, &sql, None, of, "invitations.expires_at ASC").await?;
    }
    if caller.may("memberships.view") {
        let sql = MEMBERSHIPS.with("memberships.status = 'pending-review'");
        let of = ("memberships.account_id", only);
        memberships = attention(db, &sql, None, of, "memberships.updated_at ASC").await?;
        let reader = memberships::Reader::of(caller, is_admin);
        let told = memberships.into_iter().map(|row| reader.membership(row));
        memberships = told.collect();
    }
    if caller.may("security.manage") {
        let of = ("memberships.account_id", only);
        let order = "api_keys.api_key_id, memberships.account_id, rotation_due_at ASC";
        keys = attention(db, DUE, Some(&now()), of, order).await?;
    }
    let sql = accounts::ACCOUNTS.with("status = 'suspended'");
    let suspended = attention(db, &sql, None, ("account_id", only), "updated_at DESC").await?;
    Ok(Answer::ok(json!({
        "accounts": accounts,
        "account_total": total,
        "attention": {
            "pending_invitations": invitations,
            "api_keys_needing_rotation": keys,
            "suspended_accounts": suspended,
            "memberships_awaiting_review": memberships,
        },
    })))
}

/// `listScopedAccounts`: the accounts a search finds, or the caller's own if it finds that.
async fn searched(
    db: &Pool,
    only: Option<&str>,
    search: Option<&str>,
) -> Result<(Vec<Row>, i64), Failed> {
    let search = search.unwrap_or_default();
    let Some(account) = only else {
        return accounts::found(db, search, ATTENTION).await;
    };
    let own = accounts::row(db, account).await?;
    let own: Vec<Row> = own
        .filter(|row| is_found(row, search))
        .into_iter()
        .collect();
    let total = own.len() as i64;
    Ok((own, total))
}

fn is_found(account: &Row, search: &str) -> bool {
    let search = js::trim(search).to_lowercase();
    ["name", "display_name"].iter().any(|name| {
        let name = account.get(*name).and_then(Value::as_str);
        name.is_some_and(|name| name.to_lowercase().contains(&search))
    })
}

/// `GET /access-hub/users/{userId}/account`
pub async fn account_of(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    user: &str,
) -> Result<Answer, Failed> {
    if !is_admin && caller.user_id != user {
        return Ok(crate::forbidden());
    }
    let sql = "SELECT account_id FROM identity_memberships WHERE user_id = $1 \
        ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, account_id ASC LIMIT 1";
    let row = rows::all(db, sql, &[Bind::Text(user)]).await?.pop();
    let account = row.and_then(|mut row| row.remove("account_id"));
    Ok(Answer::ok(json!({ "account_id": account })))
}

/// `AccountAccessHubReader`: what a caller may see of the people of an account, of whom `people` also says
/// whether it is told who is asked to join, and `former_members` whether those are among the users.
struct Reader<'a> {
    members: memberships::Reader<'a>,
    api_keys: bool,
}

impl<'a> Reader<'a> {
    fn of(caller: &'a Caller, is_admin: bool) -> Self {
        Self {
            members: memberships::Reader::of(caller, is_admin),
            api_keys: caller.may("security.manage"),
        }
    }

    /// What is left out of the page, as it says itself.
    fn withheld(&self) -> Vec<&'static str> {
        [
            (self.members.people, "member_contacts"),
            (self.members.people, "invitations"),
            (self.api_keys, "api_keys"),
            (self.members.former_members, "former_members"),
        ]
        .into_iter()
        .filter_map(|(may, part)| (!may).then_some(part))
        .collect()
    }

    fn user(&self, mut row: Row) -> Row {
        if !self.members.reaches(&row) {
            row.insert("primary_email".into(), Value::Null);
            row.insert("contact_methods".into(), json!([]));
        }
        row
    }

    fn key(&self, mut row: Row) -> Row {
        if !self.members.reaches(&row) {
            row.insert("user_primary_email".into(), Value::Null);
        }
        row
    }
}

/// That `user` has a membership of the account, of which `more` holds.
fn belongs(user: &str, more: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM identity_memberships AS memberships \
            WHERE memberships.account_id = $1 AND memberships.user_id = {user}{more})"
    )
}

/// `GET /access-hub/accounts/{accountId}`. Only a row makes an account here, not a stream.
pub async fn account(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    account: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    if !is_admin && caller.account_id != account {
        return Ok(crate::forbidden());
    }
    let Some(row) = accounts::row(db, account).await? else {
        return Ok(crate::found(None, accounts::NOT_FOUND));
    };
    let reader = Reader::of(caller, is_admin);
    let asked = |name: &str| query.decoded(name);
    let people = focus([asked("userId"), Some(caller.user_id.as_str())]);
    let members = focus([asked("membershipId")]);
    let (memberships, membership_total, _) = Part {
        columns: MEMBERSHIPS.columns,
        from: MEMBERSHIPS.from,
        // Whoever manages members also finds those that were revoked, to reinstate one.
        of: &format!(
            "memberships.account_id = $1{}",
            current(reader.members.finds_former())
        ),
        order: "memberships.status ASC, memberships.updated_at DESC, memberships.membership_id ASC",
        named: "(memberships.membership_id = ANY($3) OR memberships.user_id = ANY($4))",
        key: "membership_id",
        some: "false",
    }
    .read(db, account, &[&members, &people])
    .await?;
    let only = current(reader.members.former_members);
    let named = "(memberships.membership_id = ANY($3) OR memberships.user_id = ANY($4))";
    let (users, user_total, _) = Part {
        columns: PERSON,
        from: "identity_users AS users",
        of: &belongs("users.user_id", only),
        order: "users.display_name ASC, users.user_id ASC",
        named: &belongs("users.user_id", &format!("{only} AND {named}")),
        key: "user_id",
        some: "false",
    }
    .read(db, account, &[&members, &people])
    .await?;
    let (mut invitations, mut invitation_total, mut pending) = (vec![], None, None);
    if reader.members.people {
        let part = Part {
            columns: INVITATIONS.columns,
            from: INVITATIONS.from,
            of: "invitations.account_id = $1",
            order: "CASE WHEN invitations.status = 'pending' THEN 0 ELSE 1 END, \
                invitations.updated_at DESC, invitations.invitation_id ASC",
            named: "invitations.invitation_id = ANY($3)",
            key: "invitation_id",
            some: "invitations.status = 'pending'",
        };
        let ids = focus([asked("invitationId")]);
        let (rows, total, some) = part.read(db, account, &[&ids]).await?;
        (invitations, invitation_total, pending) = (rows, Some(total), Some(some));
    }
    let (mut keys, mut key_total, mut active) = (vec![], None, None);
    if reader.api_keys {
        let part = Part {
            columns: KEYS.columns,
            from: KEYS.from,
            of: &belongs("api_keys.user_id", only),
            order: "CASE WHEN api_keys.status = 'active' THEN 0 ELSE 1 END, \
                api_keys.updated_at DESC, api_keys.api_key_id ASC",
            named: "api_keys.api_key_id = ANY($3)",
            key: "api_key_id",
            some: "api_keys.status = 'active'",
        };
        let ids = focus([asked("apiKeyId")]);
        let (rows, total, some) = part.read(db, account, &[&ids]).await?;
        (keys, key_total, active) = (rows, Some(total), Some(some));
    }
    let mut streams = vec![format!("identity.account-{account}")];
    for (kind, rows, key) in [
        ("membership", &memberships, "membership_id"),
        ("user", &users, "user_id"),
        ("invitation", &invitations, "invitation_id"),
        ("api-key", &keys, "api_key_id"),
    ] {
        for row in rows {
            streams.push(format!("identity.{kind}-{}", crate::text(row, key)?));
        }
    }
    let streams: Vec<&str> = streams.iter().map(String::as_str).collect();
    let sql = format!(
        "SELECT {EVENT} FROM event_store_events \
            WHERE stream_context_name = 'identity' AND stream_id = ANY($1) \
            ORDER BY global_position DESC LIMIT $2"
    );
    let events = rows::all(db, &sql, &[Bind::Texts(&streams), Bind::Whole(AUDIT)]).await?;
    let users: Vec<Row> = users.into_iter().map(|row| reader.user(row)).collect();
    let memberships = memberships
        .into_iter()
        .map(|row| reader.members.membership(row));
    let memberships: Vec<Row> = memberships.collect();
    let keys: Vec<Row> = keys.into_iter().map(|row| reader.key(row)).collect();
    Ok(Answer::ok(json!({
        "account": row,
        "users": users,
        "memberships": memberships,
        "invitations": invitations,
        "api_keys": keys,
        "audit_events": events,
        "user_total": user_total,
        "membership_total": membership_total,
        "invitation_total": invitation_total,
        "pending_invitation_total": pending,
        "api_key_total": key_total,
        "active_api_key_total": active,
        "withheld": reader.withheld(),
    })))
}

/// One list of an account's page.
struct Part<'a> {
    columns: &'static str,
    from: &'static str,
    /// Which rows are the account's, of those the caller may see.
    of: &'a str,
    order: &'static str,
    /// Which of them the caller asks for by id. The ids follow the account and the size of a page.
    named: &'a str,
    key: &'static str,
    /// Which of them are counted once more.
    some: &'static str,
}

impl Part<'_> {
    /// The first page, with those the caller asks for in front of it if it does not hold them. Then how
    /// many there are, and how many of the ones that are counted once more.
    async fn read(
        &self,
        db: &Pool,
        account: &str,
        focus: &[&[&str]],
    ) -> Result<(Vec<Row>, i64, i64), Failed> {
        let Self {
            columns,
            from,
            of,
            order,
            named,
            key,
            some,
        } = self;
        let mut binds = vec![Bind::Text(account), Bind::Whole(PAGE)];
        let read = format!("SELECT {columns} FROM {from} WHERE {of}");
        let sql = format!("{read} ORDER BY {order} LIMIT $2");
        let mut page = rows::all(db, &sql, &binds).await?;
        if focus.iter().any(|ids| !ids.is_empty()) {
            binds.extend(focus.iter().map(|ids| Bind::Texts(ids)));
            let sql = format!("{read} AND {named} ORDER BY {order} LIMIT $2");
            page = ahead(rows::all(db, &sql, &binds).await?, page, key);
        }
        let sql = format!(
            "SELECT COUNT(*) AS count, COUNT(*) FILTER (WHERE {some}) AS some FROM {from} WHERE {of}"
        );
        let counts = rows::all(db, &sql, &binds[..1]).await?;
        Ok((page, counted(&counts, "count")?, counted(&counts, "some")?))
    }
}

/// `withFocused`: the rows asked for that a page does not hold, and then the page.
fn ahead(mut asked: Vec<Row>, page: Vec<Row>, key: &str) -> Vec<Row> {
    let on_page: HashSet<&Value> = page.iter().filter_map(|row| row.get(key)).collect();
    asked.retain(|row| row.get(key).is_none_or(|id| !on_page.contains(id)));
    asked.extend(page);
    asked
}

/// `focusIds`: each id once, without what is too long to be one.
fn focus<'a>(given: impl IntoIterator<Item = Option<&'a str>>) -> Vec<&'a str> {
    let mut ids = Vec::new();
    for id in given.into_iter().flatten().map(js::trim) {
        if !id.is_empty() && id.encode_utf16().count() <= LONGEST_ID && !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(name: &str, value: &str) -> Row {
        Row::from_iter([(name.to_owned(), value.into())])
    }

    #[test]
    fn a_page_says_what_it_leaves_out() {
        const ALL: [&str; 4] = [
            "member_contacts",
            "invitations",
            "api_keys",
            "former_members",
        ];
        for (people, api_keys, former_members, withheld) in [
            (true, true, true, &[][..]),
            (true, true, false, &ALL[3..]),
            (true, false, false, &ALL[2..]),
            (false, true, false, &[ALL[0], ALL[1], ALL[3]]),
            (false, false, false, &ALL),
        ] {
            let members = memberships::Reader {
                user_id: "usr_1",
                people,
                former_members,
            };
            let reader = Reader { members, api_keys };
            assert_eq!(reader.withheld(), withheld);
        }
    }

    #[test]
    fn where_a_user_is_reached_is_told_to_them_and_to_who_manages_members() {
        for (people, user, is_told) in [
            (false, "usr_1", true),
            (false, "usr_2", false),
            (true, "usr_2", true),
        ] {
            let members = memberships::Reader {
                user_id: "usr_1",
                people,
                former_members: false,
            };
            let reader = Reader {
                members,
                api_keys: true,
            };
            let given = json!({ "user_id": user, "primary_email": "a", "user_primary_email": "a",
                "contact_methods": ["a"] });
            let row = || given.as_object().unwrap().clone();
            let (email, methods) = if is_told {
                (json!("a"), json!(["a"]))
            } else {
                (Value::Null, json!([]))
            };
            let told = reader.user(row());
            assert_eq!(told["primary_email"], email, "{user} {people}");
            assert_eq!(told["contact_methods"], methods, "{user} {people}");
            assert_eq!(
                reader.key(row())["user_primary_email"],
                email,
                "{user} {people}"
            );
        }
    }

    #[test]
    fn a_page_is_led_by_what_it_does_not_hold() {
        let rows = |ids: &[&str]| ids.iter().map(|id| row("id", id)).collect::<Vec<_>>();
        for (asked, page, told) in [
            (&[][..], &["1", "2"][..], &["1", "2"][..]),
            (&["2"], &["1", "2"], &["1", "2"]),
            (&["4", "2", "3"], &["1", "2"], &["4", "3", "1", "2"]),
        ] {
            assert_eq!(ahead(rows(asked), rows(page), "id"), rows(told));
        }
    }

    #[test]
    fn an_id_is_asked_for_once_and_is_no_long_text() {
        let longest = "\u{e9}".repeat(LONGEST_ID);
        let longer = format!("{longest}x");
        let given = [
            Some(" a\u{feff}"),
            None,
            Some("a"),
            Some(""),
            Some(" "),
            Some(longest.as_str()),
            Some(longer.as_str()),
        ];
        assert_eq!(focus(given), ["a", longest.as_str()]);
        assert_eq!(focus([Some("\u{1f600}".repeat(65).as_str())]), [""; 0]);
    }

    #[test]
    fn an_account_is_found_by_either_name_in_any_letters() {
        for (search, is) in [
            ("", true),
            (" \u{a0}", true),
            ("SH\u{d6}P", true),
            (" sh\u{f6}p ", true),
            ("%", false),
            ("other", false),
        ] {
            assert_eq!(
                is_found(&row("name", "My Sh\u{f6}p"), search),
                is,
                "{search}"
            );
            assert_eq!(is_found(&row("display_name", "My Sh\u{f6}p"), search), is);
        }
    }
}
