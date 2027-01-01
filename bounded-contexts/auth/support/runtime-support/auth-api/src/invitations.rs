//! An invitation to an account, before somebody accepts it: `POST /invitations/inspect` and
//! `POST /invitations/acceptance-link/request` of `support/api-support/invitation-routes.ts`.
//!
//! What a link holds is stored by Identity, as a hash. The link itself is in the email alone.

use crate::{
    admission::Admission,
    attempts::{Attempts, Surface, Try},
    changes::Ended,
    member,
    outbox::{self, Source},
    registering::is_known,
    requests::{self, page},
    secrets,
    starting::Lifetimes,
};
use chase_sets_api_mounts::{
    Answer, Failed, Hosted, Subscription, coerce, has_caught_up, have_reached,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Trace, create_id, now};
use chase_sets_identity_api::for_auth::{ForAuth, Linked};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::{HeaderMap, StatusCode};
use serde_json::{Value, json};
use url::Url;

pub const UNAVAILABLE: &str = "Invitation is unavailable.";
pub const NOT_READY: &str = "This invitation cannot be sent yet. Try again in a moment.";
pub const NO_PROOF: &str = "Invitation acceptance token is invalid or expired.";

/// `getAuthIdentityInvitation`
const INVITATION: &str = "SELECT invitations.email, invitations.role_key, invitations.status, \
        CASE WHEN isfinite(invitations.expires_at) THEN invitations.expires_at END AS expires_at, \
        accounts.display_name AS account, inviter.display_name AS inviter \
    FROM auth_identity_invitations AS invitations \
    LEFT JOIN auth_identity_accounts AS accounts ON accounts.account_id = invitations.account_id \
    LEFT JOIN auth_identity_users AS inviter ON inviter.user_id = invitations.invited_by_user_id \
    WHERE invitations.invitation_id = $1";
/// What Auth knows of invitations, by what it has read of Identity.
const KNOWN_BY: Subscription = Subscription {
    source: "identity",
    checkpoint: "auth-identity-invitation-projection:identity:v1",
};
const PROJECTION: &str = "auth-invitation-acceptance-link-notification-intent";
const MESSAGE: &str = "auth.invitation-acceptance-link.requested";
const TEMPLATE: &str = "auth_invitation_acceptance_link";

/// Of the links to one invitation in an hour, and of those a place asks for.
pub const LINKS: [Surface; 2] = [
    Surface {
        name: "auth.invitation.acceptance-link.identifier",
        key: "AUTH_INVITATION_ACCEPTANCE_LINK_IDENTIFIER",
    },
    Surface {
        name: "auth.invitation.acceptance-link.ip",
        key: "AUTH_INVITATION_ACCEPTANCE_LINK_IP",
    },
];

/// An invitation as Auth knows it.
struct Known {
    email: String,
    role: String,
    status: String,
    /// In milliseconds, but to the second, as the TypeScript reads it. None for a time there is none of.
    until: Option<i64>,
    account: Option<String>,
    inviter: Option<String>,
}

impl Known {
    async fn of(db: &Pool, invitation: &str) -> Result<Option<Self>, Failed> {
        let row = rows::all(db, INVITATION, &[Bind::Text(invitation)])
            .await?
            .pop();
        let Some(row) = row else {
            return Ok(None);
        };
        let text = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
        let named = |name: &str| text(name).filter(|name| !name.is_empty());
        let whole = |name: &str| text(name).ok_or_else(rows::unread);
        let until = text("expires_at").map(|at| time::parse(&at));
        Ok(Some(Self {
            email: whole("email")?,
            role: whole("role_key")?,
            status: whole("status")?,
            until: match until {
                Some(Parsed::Ms(until)) => Some(until - until.rem_euclid(1000)),
                _ => None,
            },
            account: named("account"),
            inviter: named("inviter"),
        }))
    }

    fn lasts(&self, now: i64) -> bool {
        self.until.is_some_and(|until| until > now)
    }
}

/// What was stored of an invitation just before its link is asked for, which Auth may not have read yet.
#[derive(Clone, Copy)]
pub enum After<'a> {
    /// What the receipt among these headers names.
    Named(&'a HeaderMap),
    /// All of Identity up to here.
    Position(i64),
}

impl After<'_> {
    async fn is_known(self, db: &Pool) -> bool {
        match self {
            Self::Named(headers) => has_caught_up(db, headers, &KNOWN_BY).await,
            Self::Position(position) => have_reached(db, &[KNOWN_BY.checkpoint], position).await,
        }
    }
}

pub struct Invitations {
    links: Attempts,
}

impl Invitations {
    pub fn new(hosted: &Hosted) -> Self {
        let most = [requests::BY_WHOM, requests::BY_PLACE];
        Self {
            links: Attempts::new(hosted, most, LINKS),
        }
    }

    /// Keeps a new link to an invitation and has it sent to who was invited. The link before it is worth nothing
    /// from then on. `site` is where the page is, `from` where the request comes from.
    pub async fn link(
        &self,
        (db, identity): (&Pool, &ForAuth<'_>),
        (admission, lifetimes): (&Admission, Lifetimes),
        (after, trace): (After<'_>, Option<&Trace>),
        body: &Value,
        (site, from): (&str, &str),
    ) -> Result<Answer, Ended> {
        let invitation = member(body, "invitationId")?;
        let who = match invitation.as_str() {
            "" => "invitation:unknown".to_owned(),
            invitation => format!("invitation:{invitation}"),
        };
        if let Some(refused) = self.links.one_of_place(db, Try { who: &who, from }).await? {
            return Ok(refused);
        }
        // Identity asks for the link right after it stored the invitation. Auth may not know of it yet.
        let is_fresh = after.is_known(db).await;
        let now_ms = time_now()?;
        let known = Known::of(db, &invitation).await?;
        let known = known.filter(|it| it.status == "pending" && it.lasts(now_ms));
        let Some((known, until)) = known.and_then(|it| it.until.map(|until| (it, until))) else {
            return Ok(match is_fresh {
                true => unavailable(),
                false => Answer::error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "projection_freshness_timeout",
                    NOT_READY,
                ),
            });
        };
        if let Some(refused) = admission.screened(&known.email) {
            return Ok(refused);
        }

        let (id, token) = (create_id("cmd"), secrets::opaque("invite"));
        let ends = until.min(lifetimes.link_ends_ms()?);
        let hash = secrets::hashed(&token);
        let email = match identity.link_invitation(&invitation, &hash, ends).await? {
            Linked::To(email) => email,
            Linked::Unavailable => return Ok(unavailable()),
            Linked::Refused => return Ok(told(StatusCode::FORBIDDEN, NO_PROOF)),
        };
        let leads = leads_to(site, &body["landingPath"], (&invitation, &token));
        let leads = leads.ok_or_else(|| Failed("a site that is none".into()))?;
        let request = trace.map_or(id.as_str(), |trace| &trace.trace_id);
        let message = message(&known, &email, &leads, (&id, request));
        let source = Source {
            id: &id,
            projection: PROJECTION,
            at: &now(),
            tries: 3,
        };
        outbox::send(&mut db.session().await?, &message, &source).await?;
        let ends = time::iso(ends).ok_or_else(|| Failed("a time out of its range".into()))?;
        Ok(Answer::ok(
            json!({ "invitationId": invitation, "expiresAt": ends }),
        ))
    }
}

/// Whether what somebody was sent still lets them accept, and what they would accept.
pub async fn inspect(db: &Pool, identity: &ForAuth<'_>, body: &Value) -> Result<Answer, Failed> {
    let invitation = member(body, "invitationId")?;
    let token = member(body, "token")?;
    let is = |status: &str| Ok(Answer::ok(json!({ "status": status })));
    let known = match invitation.as_str() {
        "" => None,
        invitation => Known::of(db, invitation).await?,
    };
    let Some(known) = known else {
        return is("unavailable");
    };
    match known.status.as_str() {
        "accepted" => return is("accepted"),
        "cancelled" | "declined" => return is("revoked"),
        "expired" => return is("expired"),
        _ if !known.lasts(time_now()?) => return is("expired"),
        _ => {}
    }
    // Whatever keeps Identity from saying so, nobody is let in for it.
    let hash = secrets::hashed(&token);
    if token.is_empty() || !matches!(identity.is_invited_by(&invitation, &hash).await, Ok(true)) {
        return is("unavailable");
    }
    // Whoever is new is shown what they agree to before they accept.
    let email = js::trim(&known.email).to_lowercase();
    let is_new = !is_known(db, &email).await?;
    Ok(Answer::ok(json!({
        "status": "pending",
        "invitationId": invitation,
        "email": known.email,
        "registers": is_new,
        "accountName": known.account.as_deref().unwrap_or("Chase Sets account"),
        "invitedByName": known.inviter.as_deref().unwrap_or("An account owner"),
        "roleLabel": titled(&known.role),
    })))
}

fn told(status: StatusCode, why: &str) -> Answer {
    Answer::new(status, json!({ "error": why }))
}

fn unavailable() -> Answer {
    told(StatusCode::NOT_FOUND, UNAVAILABLE)
}

fn time_now() -> Result<i64, Failed> {
    match time::parse(&now()) {
        Parsed::Ms(now) => Ok(now),
        _ => Err(Failed("the clock is out of its range".into())),
    }
}

/// A role as it is shown: each word of it with a capital letter.
fn titled(role: &str) -> String {
    let word = |word: &str| match word.chars().next() {
        Some(first) if first.is_ascii_lowercase() => {
            format!("{}{}", first.to_ascii_uppercase(), &word[1..])
        }
        _ => word.to_owned(),
    };
    role.split('-').map(word).collect::<Vec<_>>().join("-")
}

/// `buildInvitationAcceptanceLink`: to a page of the site that is named, or to the invitation's own.
fn leads_to(site: &str, path: &Value, (invitation, token): (&str, &str)) -> Option<String> {
    let site = Url::parse(site).ok()?;
    let own = format!("/invite/{}", coerce::encode_uri_component(invitation));
    let leads = site.join(page(path).unwrap_or(&own)).ok()?;
    let mut leads = match leads.origin() == site.origin() {
        true => leads,
        false => site.join(&own).ok()?,
    };
    for (name, value) in [("invitationId", invitation), ("token", token)] {
        // `URLSearchParams.set`: in the place of the first of that name, and of all others.
        let mut is_set = false;
        let mut pairs = Vec::new();
        for (key, old) in leads.query_pairs() {
            let is_it = key == name;
            if is_it && is_set {
                continue;
            }
            is_set |= is_it;
            pairs.push((
                key.into_owned(),
                if is_it {
                    value.into()
                } else {
                    old.into_owned()
                },
            ));
        }
        if !is_set {
            pairs.push((name.into(), value.into()));
        }
        leads.query_pairs_mut().clear().extend_pairs(pairs);
    }
    Some(leads.into())
}

/// `mapInvitationAcceptanceLinkRequestedToNotification`
fn message(known: &Known, email: &str, link: &str, (id, request): (&str, &str)) -> Value {
    let account = known.account.as_deref().unwrap_or("a Chase Sets account");
    let role = match known.role.as_str() {
        "viewer" => "Viewer",
        role => role,
    };
    let subject = format!("You're invited to {account}");
    let data = json!({ "invitationLink": link, "accountName": account, "roleLabel": role });
    let channel = json!({
        "channel": "email",
        "to": [{ "email": email }],
        "subject": subject,
        "templateId": TEMPLATE,
        "templateVersion": 1,
        "templateData": data,
    });
    json!({
        "messageType": MESSAGE,
        "criticality": "security",
        "title": subject,
        "body": "Use this secure link to accept your Chase Sets invitation.",
        "templateId": TEMPLATE,
        "templateVersion": 1,
        "locale": "en",
        "templateData": data,
        "channels": [channel],
        "idempotencyKey": format!("auth:invitation-acceptance-link:{id}"),
        "correlationId": request,
        "actor": { "userId": null, "accountId": null },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_role_is_shown_with_capital_letters() {
        for (role, shown) in [
            ("viewer", "Viewer"),
            ("account-admin", "Account-Admin"),
            ("a--b-", "A--B-"),
            ("Owner", "Owner"),
            ("\u{e9}t\u{e9}", "\u{e9}t\u{e9}"),
            ("", ""),
        ] {
            assert_eq!(titled(role), shown);
        }
    }

    /// Each is what the TypeScript builds.
    #[test]
    fn a_link_names_the_invitation_and_what_proves_it() {
        let leads = |path: Value| leads_to("https://shop.example", &path, ("ivt_1", "invite_a"));
        let own = "https://shop.example/invite/ivt_1?invitationId=ivt_1&token=invite_a";
        for path in [
            Value::Null,
            json!(""),
            json!(7),
            json!("//elsewhere.example"),
            json!("https://elsewhere.example/"),
            json!("/\\elsewhere.example"),
        ] {
            assert_eq!(leads(path).as_deref(), Some(own));
        }
        for (path, to) in [
            ("/join", "/join?invitationId=ivt_1&token=invite_a"),
            (
                " /a b/../c?x=1&token=old&y=%20z&token=older#here ",
                "/c?x=1&token=invite_a&y=+z&invitationId=ivt_1#here",
            ),
        ] {
            let to = format!("https://shop.example{to}");
            assert_eq!(leads(json!(path)), Some(to));
        }
        let odd = leads_to("https://shop.example", &Value::Null, ("a/b?c", "t"));
        let own = "https://shop.example/invite/a%2Fb%3Fc?invitationId=a%2Fb%3Fc&token=t";
        assert_eq!(odd.as_deref(), Some(own));
        assert_eq!(leads_to("nowhere", &Value::Null, ("a", "t")), None);
    }

    #[test]
    fn an_email_names_the_account_or_says_that_it_is_one_of_ours() {
        let mut known = Known {
            email: "old@example.test".into(),
            role: "viewer".into(),
            status: "pending".into(),
            until: Some(2),
            account: None,
            inviter: None,
        };
        assert!(known.lasts(1) && !known.lasts(2));
        let told = message(
            &known,
            "a@example.test",
            "https://shop.example/x",
            ("cmd_1", "r"),
        );
        assert_eq!(told["title"], "You're invited to a Chase Sets account");
        assert_eq!(told["templateData"]["roleLabel"], "Viewer");
        assert_eq!(told["channels"][0]["to"][0]["email"], "a@example.test");
        (known.account, known.role) = (Some("Shop".into()), "account-admin".into());
        let told = message(
            &known,
            "a@example.test",
            "https://shop.example/x",
            ("cmd_1", "r"),
        );
        assert_eq!(told["channels"][0]["subject"], "You're invited to Shop");
        assert_eq!(told["templateData"]["roleLabel"], "account-admin");
    }
}
