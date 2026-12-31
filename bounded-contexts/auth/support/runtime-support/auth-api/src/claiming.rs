//! How a guest at checkout becomes somebody, whose account that of the guest is from then on: the last steps of
//! `support/api-support/guest-checkout-routes.ts`.
//!
//! A guest may do so where they are, with the token of a link or a passkey, as long as nobody has their address yet.
//! The link that is sent to the address shows that it is theirs, so it also does for somebody who is there already.

use crate::{
    changes::{Changes, Ended, Evidence},
    first_proof::{self, Stands},
    guests::{self, Guest},
    member,
    outbox::{self, Source},
    passkey_making, passkey_sign_in, passwords,
    reached::{self, With},
    secrets,
    sites::Site,
    starting::{Given, Lifetimes, Proven, is_unavailable},
    switched_off,
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, create_id, now};
use chase_sets_identity_api::for_auth::{ForAuth, Sort};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use url::Url;

pub const NO_LINK: &str = "Claim link is invalid or expired.";
pub const OTHER_EMAIL: &str = "Passkey challenge does not match this email.";
/// What a sign-in with a link to an address begins with.
const BY_LINK: &str = "magic-link";
/// Where a link leads whose page names no site.
const SITE: &str = "https://chasesets.com";
const PROJECTION: &str = "auth-guest-checkout-claim-link-notification-intent";
const TEMPLATE: &str = "auth_guest_checkout_claim_link";
const TITLE: &str = "Save your Chase Sets order";

/// `insertGuestCheckoutClaimToken`
const KEEP: &str = "INSERT INTO identity_guest_checkout_claim_tokens \
        (token_id, account_id, payment_id, email, display_name, token_hash, continuation_hash, expires_at, \
            created_at) \
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::timestamptz, now())";
/// `consumeGuestCheckoutClaimToken`
const USE: &str = "UPDATE identity_guest_checkout_claim_tokens SET consumed_at = now() \
    WHERE token_hash = $1 AND account_id = $2 AND payment_id = $3 AND email = $4 \
        AND consumed_at IS NULL AND expires_at > now() \
    RETURNING token_id";
/// `consumeGuestCheckoutClaimContinuationToken`
const FOLLOW: &str = "UPDATE identity_guest_checkout_claim_tokens SET consumed_at = now() \
    WHERE continuation_hash = $1 AND payment_id = $2 AND consumed_at IS NULL AND expires_at > now() \
    RETURNING account_id, email, display_name";

/// `POST /guest-checkout/claim-link/request`: one token for the page the guest is on, and one in a link that is sent to
/// their address. Either lets one person in, once.
pub async fn link(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    guest: &Guest,
    body: &Value,
) -> Result<Answer, Ended> {
    let Some(contact) = &guest.contact else {
        return Ok(guests::no_contact());
    };
    let (id, token) = (create_id("cmd"), secrets::opaque("claim"));
    let continuation = secrets::opaque("claim-continuation");
    let expires_at = lifetimes.link_ends()?;
    let payment = member(body, "paymentId")?;
    let payment = js::trim(&payment);
    let leads = page(&body["origin"], payment, &continuation)?;
    let kept: [&str; 8] = [
        &id,
        &guest.account,
        payment,
        &contact.email,
        &contact.name,
        &secrets::hashed(&token),
        &secrets::hashed(&continuation),
        &expires_at,
    ];
    rows::all(changes.db, KEEP, &kept.map(Bind::Text)).await?;

    let trace = changes.context.trace.as_ref();
    let request = trace.map_or(id.as_str(), |trace| &trace.trace_id);
    let key = format!("auth:guest-checkout-claim-link:{id}");
    let message = message(&contact.email, &leads, &key, request);
    let source = Source {
        id: &id,
        projection: PROJECTION,
        at: &now(),
        tries: 3,
    };
    outbox::send(&mut changes.db.session().await?, &message, &source).await?;
    Ok(Answer::ok(
        json!({ "tokenId": id, "token": token, "expiresAt": expires_at }),
    ))
}

/// `buildClaimContinuationLink`
fn page(origin: &Value, payment: &str, continuation: &str) -> Result<String, Failed> {
    let named = origin.as_str().map(js::trim);
    let named = named.and_then(|named| Url::parse(named).ok());
    let named = named.filter(|named| ["http", "https"].contains(&named.scheme()));
    let site = named.map_or_else(|| SITE.to_owned(), |it| it.origin().ascii_serialization());
    let path = coerce::encode_uri_component(payment);
    let leads = Url::parse(&site).and_then(|site| site.join(&format!("/checkout/payments/{path}")));
    let mut leads = leads.map_err(|_| Failed("a link that leads nowhere".into()))?;
    leads
        .query_pairs_mut()
        .append_pair("claimContinuation", continuation);
    Ok(leads.into())
}

/// `mapGuestCheckoutClaimLinkRequestedToNotification`, with the one channel it has.
fn message(email: &str, link: &str, key: &str, request: &str) -> Value {
    let data = json!({ "claimLink": link });
    let channel = json!({
        "channel": "email",
        "to": [{ "email": email }],
        "subject": TITLE,
        "templateId": TEMPLATE,
        "templateVersion": 1,
        "templateData": data,
    });
    json!({
        "messageType": "auth.guest-checkout-claim-link.requested",
        "criticality": "security",
        "title": TITLE,
        "body": "Use this secure link to save your guest checkout order.",
        "templateId": TEMPLATE,
        "templateVersion": 1,
        "locale": "en",
        "templateData": data,
        "channels": [channel],
        "idempotencyKey": key,
        "correlationId": request,
        "actor": { "userId": null, "accountId": null },
    })
}

/// `POST /guest-checkout/claim-with-magic-link`, with the token of the page they are on.
pub async fn by_token(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    identity: &Pool,
    guest: &Guest,
    body: &Value,
) -> Result<Answer, Ended> {
    let db = changes.db;
    let Some(contact) = &guest.contact else {
        return Ok(guests::no_contact());
    };
    let email = (Sort::Email, contact.email.as_str());
    if reached::known(db, email).await?.is_some() {
        return Ok(guests::sign_in_first());
    }
    let hash = secrets::hashed(&member(body, "token")?);
    let payment = member(body, "paymentId")?;
    let of: [&str; 4] = [&hash, &guest.account, js::trim(&payment), &contact.email];
    if rows::all(db, USE, &of.map(Bind::Text)).await?.is_empty() {
        return Ok(no_link());
    }
    let since = first_proof::clock(changes).await?;
    if let Some(refused) = taken(db, &contact.email).await? {
        return Ok(refused);
    }
    let (trace, theirs) = (changes.context.trace.clone(), Commits::default());
    let identity = ForAuth::new(identity, changes.marketplace, trace, &theirs);
    let name = member(body, "displayName")?;
    let user = identity.make_user(&contact.email, named(&name, &contact.email));
    let user = user.await?;
    let evidence = Evidence {
        user: &user,
        since: Some(&since),
        settles: false,
        selection: None,
    };
    let of = (guest.account.as_str(), evidence, BY_LINK);
    let given = claim(changes, lifetimes, &identity, of).await?;
    guest.end(db).await?;
    changes.commits.put_first(&theirs);
    Ok(Answer::ok(given.told()))
}

/// `POST /guest-checkout/claim-with-passkey`, which the browser made for the address of the guest.
pub async fn by_passkey(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    identity: &Pool,
    guest: &Guest,
    (body, site): (&Value, Option<&Site>),
) -> Result<Answer, Ended> {
    let db = changes.db;
    let Some(contact) = &guest.contact else {
        return Ok(guests::no_contact());
    };
    let email = (Sort::Email, contact.email.as_str());
    if reached::known(db, email).await?.is_some() {
        return Ok(guests::sign_in_first());
    }
    let asked = passkey_making::asked(db, body).await?;
    let asked = asked.filter(|asked| asked.email.as_deref() == Some(&contact.email));
    let new = asked
        .as_ref()
        .and_then(|asked| asked.answered_by(body, site));
    let (Some(asked), Some((new, called))) = (asked, new) else {
        let body = json!({ "error": passkey_sign_in::EXPIRED });
        return Ok(Answer::new(StatusCode::UNAUTHORIZED, body));
    };
    let since = first_proof::clock(changes).await?;
    if let Some(refused) = taken(db, &contact.email).await? {
        return Ok(refused);
    }
    let (trace, theirs) = (changes.context.trace.clone(), Commits::default());
    let identity = ForAuth::new(identity, changes.marketplace, trace, &theirs);
    let name = member(body, "displayName")?;
    let user = identity.make_user(&contact.email, named(&name, &contact.email));
    let user = user.await?;
    // It was asked for by somebody who had the address then, and who is not this one.
    if asked.user.is_some_and(|user| !user.is_empty()) {
        let body = json!({ "error": OTHER_EMAIL });
        return Ok(Answer::new(StatusCode::UNAUTHORIZED, body));
    }
    let evidence = Evidence {
        user: &user,
        since: Some(&since),
        settles: false,
        selection: None,
    };
    passkey_making::keep_first(changes, &identity, evidence, (&called, &new), body).await?;
    let of = (guest.account.as_str(), evidence, "passkey");
    let given = claim(changes, lifetimes, &identity, of).await?;
    guest.end(db).await?;
    changes.commits.put_first(&theirs);
    Ok(Answer::ok(given.told()))
}

/// `POST /guest-checkout/claim-with-continuation`, with what the link holds that was sent to their address. Whoever
/// follows it may be nobody to this browser. `payment` is trimmed.
pub async fn by_link(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    with: With<'_>,
    [payment, continuation]: [&str; 2],
) -> Result<Answer, Ended> {
    let db = changes.db;
    let hash = secrets::hashed(continuation);
    let of = [&hash, payment].map(Bind::Text);
    let Some(used) = rows::all(db, FOLLOW, &of).await?.pop() else {
        return Ok(no_link());
    };
    let of = |name: &str| used[name].as_str().ok_or_else(rows::unread);
    let (account, email) = (of("account_id")?, of("email")?);
    let contact = (Sort::Email, email);
    let known = reached::known(db, contact).await?;
    if known
        .as_ref()
        .is_some_and(|it| is_unavailable(Some(&it.status)))
    {
        return Ok(passwords::unavailable());
    }
    if let Some(known) = &known
        && switched_off::is_off(with.identity, &known.id, BY_LINK).await?
    {
        return Ok(no_link());
    }
    let (trace, theirs) = (changes.context.trace.clone(), Commits::default());
    let identity = ForAuth::new(with.identity, changes.marketplace, trace, &theirs);
    let (user, stands) = match known {
        Some(known) => {
            let proof = (known.id.as_str(), known.is_verified);
            let stands = reached::proved(changes, with, proof, contact).await?;
            let Some(stands) = stands else {
                return Ok(passwords::unavailable());
            };
            (known.id, stands)
        }
        None => {
            let name = used["display_name"].as_str().unwrap_or_default();
            let user = identity.make_user(email, named(name, email)).await?;
            let stands = Stands {
                since: first_proof::clock(changes).await?,
                has_ended: false,
            };
            (user, stands)
        }
    };
    identity.verify(&user, contact).await?;
    let evidence = Evidence {
        user: &user,
        since: Some(&stands.since),
        settles: stands.has_ended,
        selection: None,
    };
    let of = (account, evidence, BY_LINK);
    let given = claim(changes, lifetimes, &identity, of).await?;
    guests::end_all(db, account).await?;
    changes.commits.put_first(&theirs);
    Ok(Answer::ok(stands.told(given.told())))
}

/// What whoever has the address by now is told: `resolveClaimUser`, of somebody who was to be new.
async fn taken(db: &Pool, email: &str) -> Result<Option<Answer>, Failed> {
    let known = reached::known(db, (Sort::Email, email)).await?;
    Ok(
        known.map(|known| match is_unavailable(Some(&known.status)) {
            true => passwords::unavailable(),
            false => guests::sign_in_first(),
        }),
    )
}

/// `normalizeDisplayName`
fn named<'a>(name: &'a str, email: &'a str) -> &'a str {
    match js::trim(name) {
        "" => reached::called(email),
        name => name,
    }
}

fn no_link() -> Answer {
    Answer::new(StatusCode::UNAUTHORIZED, json!({ "error": NO_LINK }))
}

/// `claimGuestAccountAndStartSession`: the account is theirs, and they are signed in for it.
async fn claim(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    identity: &ForAuth<'_>,
    (account, evidence, method): (&str, Evidence<'_>, &str),
) -> Result<Given, Ended> {
    let membership = identity.give_guest_account(account, evidence.user).await?;
    let memberships = [reached::member_of([&membership, account], reached::OWNER)];
    let proven = Proven {
        evidence,
        method,
        account: Some(account),
        destination: None,
        memberships: Some(&memberships),
    };
    changes.sign_in(lifetimes, proven).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_leads_to_the_payment_on_the_site_it_was_asked_for_on() {
        let page = |origin: Value, payment| page(&origin, payment, "claim-continuation_1").unwrap();
        for (origin, site) in [
            (
                json!(" https://Shop.example/a?b#c "),
                "https://shop.example",
            ),
            (json!("http://localhost:5173"), "http://localhost:5173"),
            (json!("ftp://shop.example"), SITE),
            (json!("shop.example"), SITE),
            (json!(""), SITE),
            (json!(7), SITE),
            (Value::Null, SITE),
        ] {
            let wanted =
                format!("{site}/checkout/payments/pay_1?claimContinuation=claim-continuation_1");
            assert_eq!(page(origin, "pay_1"), wanted);
        }
        for (payment, path) in [
            ("a b/c?d#e", "payments/a%20b%2Fc%3Fd%23e"),
            ("", "payments/"),
            ("..", ""),
        ] {
            let wanted = format!("{SITE}/checkout/{path}?claimContinuation=claim-continuation_1");
            assert_eq!(page(Value::Null, payment), wanted);
        }
    }

    #[test]
    fn whoever_gives_no_name_is_called_by_their_address() {
        assert_eq!(named(" Ada ", "eve@example.test"), "Ada");
        assert_eq!(named(" \u{a0}", "eve@example.test"), "eve");
    }

    #[test]
    fn a_link_is_told_in_the_message_and_in_its_channel() {
        let message = message("a@example.test", "https://x.example/", "auth:a:1", "trace");
        let channel = &message["channels"][0];
        assert_eq!(channel["to"], json!([{ "email": "a@example.test" }]));
        for data in [&message["templateData"], &channel["templateData"]] {
            assert_eq!(data.to_string(), r#"{"claimLink":"https://x.example/"}"#);
        }
    }
}
