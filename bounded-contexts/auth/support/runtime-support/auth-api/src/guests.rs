//! Checking out as a guest, who has an account and a token of it before they are anybody:
//! `support/api-support/guest-checkout-routes.ts`. How a guest becomes somebody is in `claiming.rs`.
//!
//! All but the first and the last step of it are asked for by our own servers alone, which send a secret with the
//! request. `middleware/auth-context.ts` of the TypeScript host asks for that before anything else.

use crate::{
    SIGNED_OUT,
    attempts::{Attempts, Surface, Try},
    changes::{Changes, Ended},
    member, reached, secrets,
    starting::Lifetimes,
};
use chase_sets_api_mounts::{
    Acting, Answer, Call, Commits, Failed, Hosted, Limit,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::Credentials;
use chase_sets_event_store::{Pool, create_id};
use chase_sets_identity_api::for_auth::{ForAuth, Sort};
use chase_sets_projection_runner::js;
use http::{HeaderMap, StatusCode};
use serde_json::{Value, json};

/// What only our own servers know, and the header they send it in.
pub const SECRET: &str = "PLATFORM_INTERNAL_AUTH_SECRET";
pub const HEADER: &str = "x-chase-sets-internal-auth";
/// `AUTH_GUEST_CHECKOUT_ROLE_KEY`
pub const ROLE: &str = "guest-buyer";

pub const NO_GUEST: &str = "Guest checkout token required.";
pub const NO_CONTACT: &str = "Email and name are required to continue guest checkout.";
pub const LOCKED: &str = "Guest contact cannot be changed after it is set.";
pub const SIGN_IN_FIRST: &str = "Sign in to continue checkout with this email.";

/// `upsertGuestCheckoutToken`, under an id that nobody has yet.
const KEEP: &str = "INSERT INTO identity_guest_checkout_tokens \
        (token_id, account_id, contact_email, contact_name, token_hash, expires_at, created_at, updated_at) \
    VALUES ($1, $2, NULL, NULL, $3, $4::text::timestamptz, now(), now())";
/// `getGuestCheckoutTokenByHash`
const HELD: &str = "SELECT account_id, contact_email, contact_name \
    FROM identity_guest_checkout_tokens \
    WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()";
/// `bindGuestCheckoutContact`: whoever is first says who the guest is.
const BIND: &str = "UPDATE identity_guest_checkout_tokens \
    SET contact_email = $3, contact_name = $4, updated_at = now() \
    WHERE token_hash = $1 AND account_id = $2 AND revoked_at IS NULL AND expires_at > now() \
        AND NULLIF(BTRIM(COALESCE(contact_email, '')), '') IS NULL \
        AND NULLIF(BTRIM(COALESCE(contact_name, '')), '') IS NULL \
    RETURNING token_id";
/// `revokeGuestCheckoutTokenByHash`
const REVOKE: &str = "UPDATE identity_guest_checkout_tokens \
    SET revoked_at = now(), updated_at = now() WHERE token_hash = $1 AND revoked_at IS NULL";
/// `revokeGuestCheckoutTokensForAccount`
const REVOKE_ALL: &str = "UPDATE identity_guest_checkout_tokens \
    SET revoked_at = now(), updated_at = now() WHERE account_id = $1 AND revoked_at IS NULL";

const fn an_hour(max: u32) -> Limit {
    Limit {
        max,
        window_ms: 60 * 60 * 1000,
        disabled: false,
    }
}
/// A visitor begins one for each cart, and people behind one address share the count.
pub const STARTS: Limit = Limit {
    max: 30,
    window_ms: 5 * 60 * 1000,
    disabled: false,
};
pub const CLAIMS: Limit = an_hour(20);
pub const STEPS: Limit = an_hour(5);
/// A checkout reads its contact on every page.
pub const READS: Limit = an_hour(60);
pub const READS_BY_PLACE: Limit = an_hour(300);

const fn surface(name: &'static str, key: &'static str) -> Surface {
    Surface { name, key }
}
pub const STARTS_FROM: Surface = surface(
    "auth.guest-checkout.start.ip",
    "AUTH_GUEST_CHECKOUT_START_IP",
);
pub const CLAIMS_FROM: Surface = surface(
    "auth.guest-checkout.claim.ip",
    "AUTH_GUEST_CHECKOUT_CLAIM_IP",
);
pub const STEPS_OF: Surface = surface(
    "auth.guest-checkout.claim.account",
    "AUTH_GUEST_CHECKOUT_CLAIM_ACCOUNT",
);
pub const READS_OF: Surface = surface(
    "auth.guest-checkout.contact-read.session",
    "AUTH_GUEST_CHECKOUT_CONTACT_READ_SESSION",
);
pub const READS_FROM: Surface = surface(
    "auth.guest-checkout.contact-read.ip",
    "AUTH_GUEST_CHECKOUT_CONTACT_READ_IP",
);

/// Who a guest says they are. The address is trimmed and in small letters.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Contact {
    pub email: String,
    pub name: String,
}

impl Contact {
    /// `readBoundGuestContact`. None without both.
    fn of(email: &str, name: &str) -> Option<Self> {
        let email = js::trim(email).to_lowercase();
        let name = js::trim(name).to_owned();
        (!email.is_empty() && !name.is_empty()).then_some(Self { email, name })
    }
}

/// Whoever the request comes from, by their own token.
pub struct Guest {
    pub account: String,
    /// Of their token.
    hash: String,
    pub contact: Option<Contact>,
}

/// What a guest comes with: their account, and the hash of the token of it.
pub struct Token {
    account: String,
    hash: String,
}

/// One count for each of what is asked for.
pub struct Guests {
    secret: Option<String>,
    starts: Attempts,
    claims: Attempts,
    steps: Attempts,
    reads: Attempts,
    reads_from: Attempts,
}

impl Guests {
    pub fn new(hosted: &Hosted) -> Self {
        let counted = |limit, surface| Attempts::by_place(hosted, limit, surface);
        Self {
            secret: hosted.setting(SECRET).map(str::to_owned),
            starts: counted(STARTS, STARTS_FROM),
            claims: counted(CLAIMS, CLAIMS_FROM),
            steps: counted(STEPS, STEPS_OF),
            reads: counted(READS, READS_OF),
            reads_from: counted(READS_BY_PLACE, READS_FROM),
        }
    }

    /// `hasInternalCapability`: whether one of our own servers asks. Without the secret nobody is one.
    pub fn is_ours(&self, call: &Call) -> bool {
        let sent = call.header(HEADER).unwrap_or_default();
        let ours = self.secret.as_deref();
        ours.is_some_and(|ours| secrets::is_same(&sent, ours))
    }

    /// `POST /guest-checkout/start`
    pub async fn start(
        &self,
        changes: &Changes<'_>,
        identity: &Pool,
        lifetimes: Lifetimes,
        from: &str,
    ) -> Result<Answer, Ended> {
        let db = changes.db;
        if let Some(refused) = self.starts.one_more(db, place(from)).await? {
            return Ok(refused);
        }
        // As in the TypeScript, the answer names nothing that Identity stored for it.
        let (trace, unsaid) = (changes.context.trace.clone(), Commits::default());
        let identity = ForAuth::new(identity, changes.marketplace, trace, &unsaid);
        let account = identity.open_guest_account().await?;
        let (id, token) = (create_id("cmd"), secrets::opaque("guest"));
        let (hash, expires_at) = (secrets::hashed(&token), lifetimes.guest_ends()?);
        let kept = [&id, &account, &hash, &expires_at].map(|it| Bind::Text(it));
        rows::all(db, KEEP, &kept).await?;
        let told = json!({ "accountId": account, "guestToken": token, "expiresAt": expires_at });
        Ok(Answer::new(StatusCode::CREATED, told))
    }

    /// Counts one more step of any guest from there.
    pub async fn claims(&self, db: &Pool, from: &str) -> Result<Option<Answer>, Failed> {
        self.claims.one_more(db, place(from)).await
    }

    /// Counts one more `step` of the guest with this account, or of whoever has this link.
    pub async fn steps(&self, db: &Pool, step: &str, of: &str) -> Result<Option<Answer>, Failed> {
        let counted = format!("{step}:{of}");
        self.steps.one_more(db, place(&counted)).await
    }

    /// The guest who takes this step, or what is answered to whoever is none or has taken it too often.
    pub async fn stepping(
        &self,
        db: &Pool,
        token: Option<Token>,
        step: &str,
    ) -> Result<Result<Guest, Answer>, Failed> {
        let Some(guest) = Guest::of(db, token).await? else {
            return Ok(Err(no_guest()));
        };
        let refused = self.steps(db, step, &guest.account).await?;
        Ok(refused.map_or(Ok(guest), Err))
    }

    /// `GET /guest-checkout/contact`: what this guest said of themselves, and nothing of anybody else.
    pub async fn contact(
        &self,
        db: &Pool,
        from: &str,
        token: Option<Token>,
    ) -> Result<Answer, Failed> {
        if let Some(refused) = self.reads_from.one_more(db, place(from)).await? {
            return Ok(refused);
        }
        let Some(guest) = Guest::of(db, token).await? else {
            return Ok(no_guest());
        };
        if let Some(refused) = self.reads.one_more(db, place(&guest.hash)).await? {
            return Ok(refused);
        }
        let [email, name] = guest.said();
        Ok(Answer::ok(
            json!({ "contactEmail": email, "contactName": name }),
        ))
    }
}

impl Token {
    pub fn of(call: &Call, acting: Option<&Acting>) -> Option<Self> {
        let is_guest = acting.is_some_and(|it| it.role_key == ROLE);
        let caller = call.caller.as_ref().filter(|_| is_guest)?;
        let token = Credentials::of(&call.headers).guest_token()?;
        Some(Self {
            account: caller.account_id.clone(),
            hash: secrets::hashed(&token),
        })
    }
}

impl Guest {
    /// `requireGuestCheckoutContext`
    async fn of(db: &Pool, token: Option<Token>) -> Result<Option<Self>, Failed> {
        let Some(Token { account, hash }) = token else {
            return Ok(None);
        };
        let held = Self::held(db, hash).await?;
        Ok(held.filter(|guest| guest.account == account))
    }

    async fn held(db: &Pool, hash: String) -> Result<Option<Self>, Failed> {
        let Some(row) = rows::all(db, HELD, &[Bind::Text(&hash)]).await?.pop() else {
            return Ok(None);
        };
        let [email, name] = ["contact_email", "contact_name"].map(|it| row[it].as_str());
        Ok(Some(Self {
            account: row["account_id"]
                .as_str()
                .ok_or_else(rows::unread)?
                .to_owned(),
            contact: Contact::of(email.unwrap_or_default(), name.unwrap_or_default()),
            hash,
        }))
    }

    fn said(&self) -> [Option<&str>; 2] {
        let contact = self.contact.as_ref();
        [
            contact.map(|it| it.email.as_str()),
            contact.map(|it| it.name.as_str()),
        ]
    }

    /// `POST /guest-checkout/contact`. It is said once. Whoever has an account by the address signs in.
    pub async fn say(&self, db: &Pool, body: &Value) -> Result<Answer, Failed> {
        let [email, name] = [member(body, "email")?, member(body, "displayName")?];
        let Some(asked) = Contact::of(&email, &name) else {
            return Ok(no_contact());
        };
        if self.contact.is_some() {
            return Ok(self.bound(&asked));
        }
        if reached::known(db, (Sort::Email, &asked.email))
            .await?
            .is_some()
        {
            return Ok(sign_in_first());
        }
        let binds = [&self.hash, &self.account, &asked.email, &asked.name];
        let binds = binds.map(|it| Bind::Text(it));
        if !rows::all(db, BIND, &binds).await?.is_empty() {
            return Ok(self.told(&asked));
        }
        // Another request of theirs was first, or ended it.
        let latest = Self::held(db, self.hash.clone()).await?;
        Ok(latest.map_or_else(no_guest, |latest| latest.bound(&asked)))
    }

    /// Of a guest who said it before.
    fn bound(&self, asked: &Contact) -> Answer {
        if self.contact.as_ref() == Some(asked) {
            return self.told(asked);
        }
        Answer::error(StatusCode::CONFLICT, "guest_contact_locked", LOCKED)
    }

    fn told(&self, Contact { email, name }: &Contact) -> Answer {
        Answer::ok(json!({ "accountId": self.account, "contactEmail": email, "contactName": name }))
    }

    /// `POST /guest-checkout/claim-context`: what a page shows to a guest who may become somebody.
    pub fn context(&self, body: &Value) -> Result<Answer, Failed> {
        let [email, name] = self.said();
        Ok(Answer::ok(json!({
            "accountId": self.account,
            "paymentId": member(body, "paymentId")?,
            "contactEmail": email,
            "contactName": name,
        })))
    }

    /// Ends the token they came with.
    pub async fn end(&self, db: &Pool) -> Result<(), Failed> {
        rows::all(db, REVOKE, &[Bind::Text(&self.hash)]).await?;
        Ok(())
    }
}

/// Ends every token of the account of a guest.
pub async fn end_all(db: &Pool, account: &str) -> Result<(), Failed> {
    rows::all(db, REVOKE_ALL, &[Bind::Text(account)]).await?;
    Ok(())
}

/// `POST /guest-checkout/exit`: ends the checkout whose cookie comes along, whoever sends it. Without one, or a second
/// time, there is nothing to end and the answer is the same.
pub async fn exit(db: &Pool, headers: &HeaderMap) -> Result<Answer, Failed> {
    if let Some(token) = Credentials::of(headers).guest_token() {
        rows::all(db, REVOKE, &[Bind::Text(&secrets::hashed(&token))]).await?;
    }
    Ok(Answer::ok(json!({ "status": "guest-checkout-ended" })))
}

/// What is counted by one key alone.
fn place(from: &str) -> Try<'_> {
    Try { who: "", from }
}

fn no_guest() -> Answer {
    Answer::new(StatusCode::UNAUTHORIZED, json!({ "error": NO_GUEST }))
}

pub fn no_contact() -> Answer {
    Answer::error(
        StatusCode::BAD_REQUEST,
        "guest_contact_required",
        NO_CONTACT,
    )
}

/// `accountSignInRequired`
pub fn sign_in_first() -> Answer {
    Answer::error(
        StatusCode::CONFLICT,
        "account_sign_in_required",
        SIGN_IN_FIRST,
    )
}

/// To whoever is none of our own servers.
pub fn unknown() -> Answer {
    let code = "authentication_required";
    Answer::error(StatusCode::UNAUTHORIZED, code, SIGNED_OUT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn guest(contact: Option<Contact>) -> Guest {
        Guest {
            account: "acc_1".into(),
            hash: "h".into(),
            contact,
        }
    }

    #[test]
    fn a_contact_has_an_address_and_a_name() {
        let contact = Contact::of(" Ada@Example.test\u{a0}", " Ada ").unwrap();
        assert_eq!(
            [&*contact.email, &*contact.name],
            ["ada@example.test", "Ada"]
        );
        for (email, name) in [("", "Ada"), ("ada@example.test", " \u{3000}"), ("", "")] {
            assert_eq!(Contact::of(email, name), None);
        }
    }

    #[test]
    fn a_contact_is_said_once() {
        let of = |name: &str| Contact::of("ada@example.test", name).unwrap();
        let said = guest(Some(of("Ada")));
        assert_eq!(said.bound(&of("Ada")).status, StatusCode::OK);
        for other in [said.bound(&of("Eve")), guest(None).bound(&of("Ada"))] {
            assert_eq!(other.status, StatusCode::CONFLICT);
            assert_eq!(other.body["error"]["code"], "guest_contact_locked");
        }
    }

    #[test]
    fn a_page_is_told_what_the_guest_said() {
        let told = |guest: Guest, body: Value| guest.context(&body).unwrap().body.to_string();
        assert_eq!(
            told(
                guest(Contact::of("a@example.test", "Ada")),
                json!({ "paymentId": " 7" })
            ),
            r#"{"accountId":"acc_1","paymentId":" 7","contactEmail":"a@example.test","contactName":"Ada"}"#
        );
        assert_eq!(
            told(guest(None), json!([])),
            r#"{"accountId":"acc_1","paymentId":"","contactEmail":null,"contactName":null}"#
        );
    }
}
