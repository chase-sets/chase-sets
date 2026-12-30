//! Who belongs to an account: `memberships/api/route.ts`, `memberships/api/reader.ts` and
//! `memberships/read-model/queries.ts`.

use crate::{
    Row,
    commands::{Commands, Ended, refused},
    list::List,
    members::{GRANTED, Member},
    owners::{event, is_grantable, rank},
};
use chase_sets_api_mounts::{
    Acting, Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const NOT_FOUND: &str = "Membership not found.";
pub const NO_SUCH_ROLE: &str =
    "Role key is invalid. Valid role keys: owner, manager, fulfillment, viewer.";

pub const MEMBERSHIPS: List = List {
    columns: "memberships.membership_id, memberships.user_id, users.display_name AS user_display_name, \
        users.primary_email AS user_primary_email, memberships.account_id, \
        accounts.display_name AS account_display_name, accounts.name AS account_name, memberships.role_key, \
        memberships.role_permissions, memberships.status, memberships.updated_at",
    from: "identity_memberships AS memberships \
        LEFT JOIN identity_users AS users ON users.user_id = memberships.user_id \
        LEFT JOIN identity_accounts AS accounts ON accounts.account_id = memberships.account_id",
    status: "memberships.status",
    searched: &[
        "memberships.membership_id",
        "memberships.user_id",
        "users.display_name",
        "users.primary_email",
        "memberships.account_id",
        "accounts.display_name",
        "accounts.name",
        "memberships.role_key",
    ],
    order: "memberships.updated_at DESC",
};

/// `MembershipReader`: what a caller may see of the people of an account.
#[derive(Clone, Copy)]
pub struct Reader<'a> {
    pub user_id: &'a str,
    /// Where members are reached, and those who were removed, to reinstate one.
    pub people: bool,
    /// Where those who were removed are reached.
    pub former_members: bool,
}

impl<'a> Reader<'a> {
    /// `membershipReader`
    pub fn of(caller: &'a Caller, is_admin: bool) -> Self {
        Self {
            user_id: &caller.user_id,
            people: caller.may("memberships.manage"),
            former_members: is_admin,
        }
    }

    /// `seesFormerMembers`: whether the caller finds a membership that was revoked.
    pub fn finds_former(&self) -> bool {
        self.people || self.former_members
    }

    /// Whether the caller is told where the user a row is of is reached. They always are of themselves.
    pub fn reaches(&self, row: &Row) -> bool {
        self.people || row.get("user_id").and_then(Value::as_str) == Some(self.user_id)
    }

    /// `withholdMemberContacts`: a membership without where its user is reached, unless the caller may
    /// see that, and whether they may.
    fn shown(&self, mut row: Row) -> (Row, bool) {
        let is_told = self.reaches(&row) && (self.former_members || !is_former(&row));
        if !is_told {
            row.insert("user_primary_email".into(), Value::Null);
        }
        (row, is_told)
    }

    pub fn membership(&self, row: Row) -> Row {
        self.shown(row).0
    }

    /// `membershipForReader`: a membership with what is left out of it, unless they do not find it.
    fn one(&self, row: Row) -> Option<Row> {
        if is_former(&row) && !self.finds_former() {
            return None;
        }
        let (mut row, is_told) = self.shown(row);
        let withheld: &[&str] = if is_told { &[] } else { &["member_contacts"] };
        row.insert("withheld".into(), json!(withheld));
        Some(row)
    }

    /// What is left out of a list, as it says itself.
    fn withheld(&self) -> Vec<&'static str> {
        let contacts = (!self.people).then_some("member_contacts");
        let former = (!self.former_members).then_some("former_members");
        contacts.into_iter().chain(former).collect()
    }
}

fn is_former(row: &Row) -> bool {
    row.get("status").and_then(Value::as_str) == Some("revoked")
}

/// What a membership has to be besides, unless those that were revoked count.
pub fn current(or_former: bool) -> &'static str {
    if or_former {
        ""
    } else {
        " AND memberships.status <> 'revoked'"
    }
}

/// `GET /memberships`
pub async fn all(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    query: &Query,
) -> Result<Answer, Failed> {
    let reader = Reader::of(caller, is_admin);
    let of = "memberships.account_id = $1";
    let found = format!("{of}{}", current(reader.finds_former()));
    let own = (found.as_str(), caller.account_id.as_str());
    let page = MEMBERSHIPS.scoped_rows(db, query, is_admin, own, of);
    let (rows, total) = page.await?;
    let rows: Vec<Row> = rows.into_iter().map(|row| reader.membership(row)).collect();
    let count = rows.len();
    let withheld = reader.withheld();
    Ok(Answer::ok(
        json!({ "items": rows, "total": total, "count": count, "withheld": withheld }),
    ))
}

/// `GET /memberships/{id}`. Any text may be asked for, and one nobody has is told before whose it is. One
/// that was revoked is refused to whom no list tells it, also if it is their own.
pub async fn one(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    given: &str,
) -> Result<Answer, Failed> {
    let sql = MEMBERSHIPS.one("memberships.membership_id");
    let row = rows::all(db, &sql, &[Bind::Text(given)]).await?.pop();
    let Some(row) = row else {
        return Ok(crate::found(None, NOT_FOUND));
    };
    if !is_admin && crate::some(row.get("account_id")) != Some(&caller.account_id) {
        return Ok(crate::forbidden());
    }
    let seen = Reader::of(caller, is_admin).one(row);
    Ok(seen.map_or_else(crate::forbidden, |row| Answer::ok(Value::Object(row))))
}

/// `POST /memberships`: somebody belongs to an account, in a role that is not above that of who asks. Whether
/// there is such a person or account is not looked at.
pub async fn grant(
    commands: &Commands<'_>,
    account: &str,
    acting: &Acting,
    body: &Value,
) -> Result<Answer, Ended> {
    let id = |name: &str, prefix| {
        let given = body[name].as_str().unwrap_or_default();
        crate::id(given, prefix, name)
    };
    let membership = id("membershipId", "mbr")?;
    let (user, of) = (id("userId", "usr")?, id("accountId", "acc")?);
    if !acting.is_platform_admin() && account != of {
        return Err(crate::forbidden().into());
    }
    let role = js::trim(body["roleKey"].as_str().unwrap_or_default());
    if !is_grantable(role) {
        return Err(refused(NO_SUCH_ROLE));
    }
    if rank(&acting.role_key).is_none_or(|own| rank(role) > Some(own)) {
        return Err(crate::forbidden().into());
    }
    let done = commands.carry_out(membership, |member: &Member| {
        if member.account().is_some() {
            return Err(refused("Membership has already been created."));
        }
        let granted = json!({
            "membershipId": membership,
            "userId": user,
            "accountId": of,
            "roleKey": role,
        });
        Ok(Some(event(GRANTED, granted)))
    });
    let told = done.await?.told(membership);
    Ok(Answer::new(StatusCode::CREATED, told))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_membership_is_told_as_far_as_its_reader_may_see_it() {
        const NONE: &[&str] = &[];
        const CONTACTS: &[&str] = &["member_contacts"];
        // What a membership says it leaves out, unless it is not told at all.
        for (people, former_members, user, status, withheld) in [
            (false, false, "usr_1", "active", Some(NONE)),
            (false, false, "usr_1", "revoked", None),
            (false, false, "usr_2", "active", Some(CONTACTS)),
            (false, false, "usr_2", "pending-review", Some(CONTACTS)),
            (false, false, "usr_2", "revoked", None),
            (true, false, "usr_2", "pending-review", Some(NONE)),
            (true, false, "usr_2", "revoked", Some(CONTACTS)),
            (true, false, "usr_1", "revoked", Some(CONTACTS)),
            (true, true, "usr_2", "revoked", Some(NONE)),
            (false, true, "usr_2", "active", Some(CONTACTS)),
            (false, true, "usr_1", "revoked", Some(NONE)),
        ] {
            let reader = Reader {
                user_id: "usr_1",
                people,
                former_members,
            };
            let given = json!({ "user_id": user, "status": status, "user_primary_email": "a" });
            let row = || given.as_object().unwrap().clone();
            let case = format!("{user} {status} {people} {former_members}");
            let told = reader.one(row());
            let said = told.as_ref().map(|row| row["withheld"].clone());
            assert_eq!(said, withheld.map(|parts| json!(parts)), "{case}");
            // A list that holds it tells the same of it.
            let listed = reader.membership(row());
            if let Some(told) = told {
                assert_eq!(
                    told["user_primary_email"], listed["user_primary_email"],
                    "{case}"
                );
                assert_eq!(
                    listed["user_primary_email"] == "a",
                    withheld == Some(NONE),
                    "{case}"
                );
            }
            assert_eq!(
                (&listed["user_id"], &listed["status"]),
                (&json!(user), &json!(status))
            );
        }
    }

    #[test]
    fn a_list_says_what_it_leaves_out() {
        for (people, former_members, withheld) in [
            (true, true, &[][..]),
            (true, false, &["former_members"]),
            (false, true, &["member_contacts"]),
            (false, false, &["member_contacts", "former_members"]),
        ] {
            let reader = Reader {
                user_id: "usr_1",
                people,
                former_members,
            };
            assert_eq!(reader.withheld(), withheld);
            assert_eq!(
                current(reader.finds_former()).is_empty(),
                people || former_members
            );
        }
    }
}
