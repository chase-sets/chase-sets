//! Signing in with the login of another company: `support/api-support/social-login-routes.ts`. One step sends the
//! browser there, and the other takes it back, with a code that the company tells us more for.
//!
//! Identity alone says whose a login is. An address counts as proved where the company says so, and then the same
//! follows as from a link in an email.

use crate::{
    changes::{Changes, Ended, Evidence},
    companies::{Companies, Known, Profile},
    destinations::{self, Destination, Site},
    passkeys,
    reached::{self, called, owner_of, refused_by_identity},
    registering::is_about_consent,
    secrets,
    starting::{Given, Lifetimes, Proven},
    switched_off::{self, Added},
};
use chase_sets_api_mounts::{
    Answer, Caller, Commits, Failed, Hosted, coerce, have_reached,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, room::changes_only_databases};
use chase_sets_identity_api::for_auth::{
    ForAuth, IN_DISPUTE, Login, LoginOwner, Named, Registered, Sort,
};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::{HeaderName, HeaderValue, StatusCode, header};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

/// The workspaces at Google whose people the admin site is for.
pub const WORKSPACES: &str = "ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS";

pub const NOT_SET_UP: &str = "Social login is not configured for this provider.";
pub const NO_WORKSPACE: &str = "Google Workspace SSO is not configured for admin sign-in.";
pub const UNSUPPORTED: &str = "Social login provider is unsupported.";
pub const ONLY_GOOGLE: &str = "Admin SSO only supports Google Workspace.";

const GOOGLE: &str = "google";
pub const NAMES: [&str; 2] = [GOOGLE, "facebook"];
/// Where somebody goes who asked for no page.
const HOME: &str = "/account";
pub const SESSION: &str = "chase_sets_session";
pub const SELECTION: &str = "chase_sets_account_selection";
/// What somebody agreed to before they went to a company. The page sets it.
pub const CONSENT: &str = "chase_sets_registration_consent";

/// `insertSocialLoginState`
const KEEP: &str = "INSERT INTO identity_social_login_states \
        (state_hash, provider_name, journey, return_to, expires_at, admin_destination, created_at) \
    VALUES ($1, $2, $3, $4, $5::text::timestamptz, $6::text::jsonb, now())";
/// `consumeSocialLoginState`. `created_at` to the millisecond, as Node reads it.
const USE_UP: &str = "UPDATE identity_social_login_states SET consumed_at = now() \
    WHERE state_hash = $1 AND provider_name = $2 AND consumed_at IS NULL AND expires_at > now() \
    RETURNING journey, return_to, admin_destination, \
        date_trunc('milliseconds', created_at)::text AS since";
/// `readSignInClock`, as `toISOString` writes it.
const CLOCK: &str = "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', \
    'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS now";
/// What the page that comes next reads of a person: `SOCIAL_SIGN_IN_PROJECTIONS`.
pub const READ_NEXT: [&str; 3] = [
    "auth-identity-account-projection:identity:v1",
    "auth-identity-user-projection:identity:v1",
    "auth-identity-membership-projection:identity:v1",
];

/// What somebody came for.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Journey {
    SignIn,
    Registration,
    Link,
    Admin,
}

impl Journey {
    /// `ordinaryJourney`
    fn of(name: Option<&str>) -> Self {
        match name {
            Some("registration") => Self::Registration,
            Some("link") => Self::Link,
            _ => Self::SignIn,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::SignIn => "sign-in",
            Self::Registration => "registration",
            Self::Link => "link",
            Self::Admin => "admin",
        }
    }

    /// Where somebody is told why they are not signed in.
    fn page(self) -> &'static str {
        match self {
            Self::SignIn | Self::Link => "/sign-in",
            Self::Registration => "/register",
            Self::Admin => "/access/sign-in",
        }
    }

    /// Where they choose an account.
    fn choice(self) -> &'static str {
        match self {
            Self::Admin => "/access/account-select",
            _ => "/account/select",
        }
    }
}

/// Who asks, and who else has a part in it.
#[derive(Clone, Copy)]
pub struct With<'a> {
    pub reached: reached::With<'a>,
    pub caller: Option<&'a Caller>,
    /// When the caller signed in, and the sign-in itself.
    pub since: Option<&'a str>,
    pub session: Option<&'a str>,
    /// The site that was asked, as the browser knows it.
    pub site: &'a str,
    pub query: &'a str,
    pub browser: Browser<'a>,
}

/// What a browser is given cookies by.
#[derive(Clone, Copy)]
pub struct Browser<'a> {
    /// Whether it reaches the site by HTTPS.
    pub is_secure: bool,
    /// What it sent as [`CONSENT`].
    pub kept: Option<&'a str>,
}

impl Browser<'_> {
    /// `readRegistrationConsentCookie`: what they agreed to before this way to the company. None where nobody can read
    /// it.
    fn agreed(&self, provider: &str, state: &str) -> Option<Value> {
        let mut kept = coerce::parse(self.kept?.as_bytes())?;
        let is_for_it = kept["for"] == provider && kept["attempt"] == state;
        is_for_it.then(|| kept["submission"].take())
    }

    /// `clearRegistrationConsentCookie`: it was used or refused, or they begin anew.
    fn forgets(&self) -> Option<(&'static str, &'static str, i64)> {
        self.kept.map(|_| (CONSENT, "", 0))
    }
}

impl With<'_> {
    /// As `URLSearchParams` reads it.
    fn asked(&self, name: &str) -> Option<String> {
        let mut pairs = url::form_urlencoded::parse(self.query.as_bytes());
        pairs.find_map(|(is, value)| (is == name).then(|| value.into_owned()))
    }

    /// Where a company sends the browser back to.
    fn back(&self, provider: &str) -> Result<String, Failed> {
        let site = Url::parse(self.site).ok();
        let path = format!("/api/auth/social/{provider}/callback");
        let back = site.and_then(|site| site.join(&path).ok());
        let back = back.ok_or_else(|| Failed("a request for no site".into()))?;
        Ok(back.into())
    }
}

/// Somebody who came back.
struct Came {
    provider: &'static str,
    /// What they were sent away with.
    state: String,
    journey: Journey,
    return_to: String,
    /// The page of the admin site they signed in for.
    destination: Option<Destination>,
    /// When they were sent away.
    since: Option<String>,
}

impl Came {
    /// `fallback`
    fn refuse(&self, code: &str) -> Result<Answer, Failed> {
        Ok(self.marked(told(code, self.journey, None)?))
    }

    /// Only that page shows what has to be agreed to, wherever they came from.
    fn unagreed(&self, browser: Browser<'_>) -> Result<Answer, Failed> {
        let code = "registration_consent_unavailable";
        let mut answer = told(code, Journey::Registration, Some(&self.return_to))?;
        set(&mut answer, browser.forgets(), browser.is_secure)?;
        Ok(answer)
    }

    /// Whoever cannot be told by the company alone signs in some other way, and links the login then.
    fn sign_in_first(&self, code: &str) -> Result<Answer, Failed> {
        let asked = [("journey", "link"), ("returnTo", self.return_to.as_str())];
        let start = format!("/api/auth/social/{}/start", self.provider);
        told(code, Journey::SignIn, Some(&page(&start, &asked)))
    }

    /// An instruction to the relay in front of the pages of the new admin site, and no permission. Only a sign-in
    /// that began there has it.
    fn marked(&self, mut answer: Answer) -> Answer {
        if self.destination.as_ref().is_some_and(Destination::is_pilot) {
            let name = HeaderName::from_static("x-auth-admin-pilot-workspace");
            answer.headers.push((name, HeaderValue::from_static("1")));
            let unkept = HeaderValue::from_static("no-store");
            answer.headers.push((header::CACHE_CONTROL, unkept));
        }
        answer
    }
}

/// Whose login it is, or is to be.
struct Person {
    id: String,
    is_active: bool,
    /// Whether the proved address is theirs, and known to be.
    is_reached: bool,
    is_verified: bool,
    /// Whether the login has to be linked to them.
    is_to_link: bool,
    /// What Identity made for them just now, and what they are called.
    registered: Option<(Registered, String)>,
}

impl Person {
    fn there(known: reached::Known, is_to_link: bool) -> Self {
        Self {
            is_active: known.status == "active",
            id: known.id,
            is_reached: known.is_reached,
            is_verified: known.is_verified,
            is_to_link,
            registered: None,
        }
    }

    fn is_new(&self) -> bool {
        let registered = self.registered.as_ref();
        registered.is_some_and(|(registered, _)| !registered.was_there)
    }
}

pub struct Social {
    companies: Companies,
    /// In small letters.
    workspaces: Vec<String>,
}

impl Social {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            companies: Companies::of(hosted),
            workspaces: workspaces(hosted.setting(WORKSPACES)),
        }
    }

    /// Sends the browser to a company. `site` is that of the admin pages where the address is of one.
    pub async fn start(
        &self,
        db: &Pool,
        lifetimes: Lifetimes,
        with: With<'_>,
        provider: &str,
        site: Option<Site>,
    ) -> Result<Answer, Failed> {
        if !NAMES.contains(&provider) {
            return Ok(missing(UNSUPPORTED));
        }
        let journey = with.asked("journey");
        let site = match site {
            None if journey.as_deref() == Some("admin") && provider != GOOGLE => {
                return Ok(missing(ONLY_GOOGLE));
            }
            None if journey.as_deref() == Some("admin") => Some(Site::Legacy),
            site => site,
        };
        let journey = match site {
            Some(_) => Journey::Admin,
            None => Journey::of(journey.as_deref()),
        };
        let Some(company) = self.companies.known(provider) else {
            return Ok(missing(NOT_SET_UP));
        };
        if !company.can_ask() {
            return Ok(left());
        }
        if journey == Journey::Link && with.caller.is_none() {
            return told("authentication_required", Journey::SignIn, None);
        }
        if site.is_some() && self.workspaces.is_empty() {
            return Ok(missing(NO_WORKSPACE));
        }
        let hint = with.asked("returnTo");
        let hint = hint.as_deref();
        let destination = site.map(|site| Destination::asked(hint, site));
        let hint = hint.filter(|hint| destinations::within(hint).is_some());
        let return_to = match &destination {
            Some(destination) => &destination.return_to,
            None => hint.unwrap_or(HOME),
        };
        let state = secrets::opaque("social");
        let (hash, ends) = (secrets::hashed(&state), lifetimes.company_ends()?);
        let kept = destination.as_ref().map(|page| page.kept().to_string());
        let of = [
            Bind::Text(&hash),
            Bind::Text(provider),
            Bind::Text(journey.name()),
            Bind::Text(return_to),
            Bind::Text(&ends),
            Bind::Maybe(kept.as_deref()),
        ];
        rows::all(db, KEEP, &of).await?;
        let workspace = site.and_then(|_| hinted(&self.workspaces));
        let mut answer = redirect(&company.page(&state, &with.back(provider)?, workspace))?;
        set(&mut answer, with.browser.forgets(), with.browser.is_secure)?;
        Ok(answer)
    }

    /// Takes the browser back from a company. What it was sent with is used up by the first who has it, whatever comes
    /// of it.
    pub async fn finish(
        &self,
        changes: &Changes<'_>,
        lifetimes: Lifetimes,
        with: With<'_>,
        provider: &str,
    ) -> Result<Answer, Ended> {
        let refuse = |code| Ok(told(code, Journey::SignIn, None)?);
        if !NAMES.contains(&provider) {
            return refuse("unsupported_provider");
        }
        let Some(company) = self.companies.known(provider) else {
            return refuse("provider_not_configured");
        };
        if !company.can_ask() {
            return Ok(left());
        }
        let state = with.asked("state").unwrap_or_default();
        let Some(came) = sent(changes.db, company, &state).await? else {
            return refuse("invalid_state");
        };
        if came.journey == Journey::Admin && (provider != GOOGLE || came.destination.is_none()) {
            return Ok(told("invalid_state", Journey::Admin, None)?);
        }
        let code = with.asked("code").unwrap_or_default();
        if code.is_empty() {
            let destination = came.destination.as_ref();
            return match destination.is_some_and(Destination::is_workspace) {
                true => Ok(came.refuse("invalid_state")?),
                false => refuse("invalid_state"),
            };
        }
        let back = with.back(provider)?;
        let Ok(profile) = self.companies.who(company, &code, &back).await else {
            return Ok(came.refuse("provider_failed")?);
        };
        if came.destination.is_some() && !self.workspaces.contains(&profile.workspace) {
            return Ok(came.refuse("workspace_domain_required")?);
        }
        if came.journey == Journey::Link && with.caller.is_none() {
            return Ok(came.sign_in_first("authentication_required")?);
        }
        signed_in(changes, lifetimes, with, &came, &profile).await
    }
}

/// `consumeSocialLoginState`
async fn sent(db: &Pool, company: &Known, state: &str) -> Result<Option<Came>, Failed> {
    let hash = secrets::hashed(state);
    let of = [Bind::Text(&hash), Bind::Text(company.name())];
    let Some(row) = rows::all(db, USE_UP, &of).await?.pop() else {
        return Ok(None);
    };
    let text = |name: &str| row[name].as_str().map(str::to_owned);
    let return_to = text("return_to").ok_or_else(rows::unread)?;
    let journey = text("journey").ok_or_else(rows::unread)?;
    let journey = match &*journey {
        "admin" => Journey::Admin,
        journey => Journey::of(Some(journey)),
    };
    let kept = &row["admin_destination"];
    let destination = match journey {
        Journey::Admin if kept.is_null() => {
            Some(Destination::asked(Some(&return_to), Site::Legacy))
        }
        Journey::Admin => Destination::read(kept),
        _ => None,
    };
    Ok(Some(Came {
        provider: company.name(),
        state: state.to_owned(),
        journey,
        return_to,
        destination,
        since: text("since"),
    }))
}

/// Who came back is known by now, as far as the company tells.
async fn signed_in(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    with: With<'_>,
    came: &Came,
    profile: &Profile,
) -> Result<Answer, Ended> {
    let (db, theirs) = (changes.db, Commits::default());
    let trace = changes.context.trace.clone();
    let identity = ForAuth::new(with.reached.identity, changes.marketplace, trace, &theirs);
    // Only Identity's claim says whose it is. What Auth has read of its links lets in nobody.
    let owner = match identity.login_owner(came.provider, &profile.subject).await {
        Err(_) => return Ok(came.refuse("provider_failed")?),
        Ok(LoginOwner::Disputed) => return Ok(came.refuse("provider_link_repair_required")?),
        Ok(LoginOwner::User(owner)) => Some(owner),
        Ok(LoginOwner::Nobody) => None,
    };
    let linker = with.caller.filter(|_| came.journey == Journey::Link);
    if let (Some(linker), Some(owner)) = (linker, &owner)
        && *owner != linker.user_id
    {
        return Ok(came.refuse("provider_already_linked")?);
    }
    let email = js::trim(profile.email.as_deref().unwrap_or_default()).to_lowercase();
    let whose = Whose {
        owner: owner.as_deref(),
        linker,
        email: &email,
    };
    let person = match whom(db, with, &identity, came, profile, whose).await? {
        Ok(person) => person,
        Err(refused) => return Ok(refused),
    };
    if !person.is_active {
        return Ok(came.refuse("user_unavailable")?);
    }
    let destination = came.destination.as_ref();
    if destination.is_some() && person.is_to_link {
        let theirs = changes.memberships(&person.id, destination).await?;
        if theirs.is_empty() {
            return Ok(came.refuse("admin_permission_required")?);
        }
    }

    // Only a link that somebody asks for, signed in by another way, turns on what was switched off.
    let mut turns_on = false;
    if let Some(linker) = linker.filter(|_| person.is_to_link) {
        let own = (linker.user_id.as_str(), with.session);
        match switched_off::added(changes, with.reached.identity, own, came.provider).await {
            Ok(Added::Refused) => return Ok(came.refuse("authentication_required")?),
            Ok(added) => turns_on = added == Added::TurnsOn,
            Err(_) => return Ok(came.refuse("provider_failed")?),
        }
    } else {
        match switched_off::is_off(with.reached.identity, &person.id, came.provider).await {
            Ok(false) => {}
            Ok(true) => return Ok(came.refuse("user_unavailable")?),
            Err(_) => return Ok(came.refuse("provider_failed")?),
        }
    }

    let contact = (Sort::Email, email.as_str());
    let is_proved = profile.email.is_some() && profile.is_verified && !person.is_new();
    let mut proof = None;
    if is_proved && person.is_reached {
        match reached::proved(changes, with.reached, &person.id, contact).await {
            Err(_) => return Ok(came.refuse("provider_failed")?),
            Ok(None) => return Ok(came.refuse("user_unavailable")?),
            Ok(stands) => proof = stands,
        }
    } else if owner.is_some()
        && passkeys::is_ended(db, &person.id, came.provider, &profile.subject).await?
    {
        return Ok(came.refuse("authentication_required")?);
    }
    // Without a proof of its own, a link rests on the sign-in that asks for it, and a sign-in on when it began.
    let since = match (&proof, linker) {
        (Some(proof), _) => Some(proof.since.as_str()),
        (None, Some(_)) => with.since,
        (None, None) => came.since.as_deref(),
    };
    let has_ended = proof.as_ref().is_some_and(|proof| proof.has_ended);
    let evidence = Evidence {
        user: &person.id,
        since,
        settles: has_ended,
        selection: None,
    };
    if person.is_to_link {
        // Read before it is looked at: a link that a first proof overtakes is dated before that proof, which ends it.
        let at = clock(db).await?;
        if evidence.has_ended(db).await? {
            return Ok(came.refuse("authentication_required")?);
        }
        let login = Login {
            provider: came.provider,
            subject: &profile.subject,
            email: &email,
            at: &at,
            turns_on,
        };
        let linked = match identity.link_login(&person.id, login).await {
            Ok(Ok(())) if profile.is_verified => identity.verify(&person.id, contact).await,
            Ok(Ok(())) => Ok(()),
            Ok(Err(refused)) => return Ok(came.refuse(why_unlinked(&refused))?),
            Err(failed) => Err(failed),
        };
        if linked.is_err() {
            return Ok(came.refuse("provider_failed")?);
        }
    } else if is_proved
        && person.is_reached
        && !person.is_verified
        && identity.verify(&person.id, contact).await.is_err()
    {
        return Ok(came.refuse("provider_failed")?);
    }

    let memberships = match &person.registered {
        None => None,
        Some((registered, name)) => {
            let mirror = [Bind::Text(&registered.account), Bind::Text(name)];
            rows::all(db, reached::MIRROR, &mirror).await?;
            Some([owner_of(registered)])
        }
    };
    let registered = person.registered.as_ref();
    let proven = Proven {
        evidence,
        method: came.provider,
        account: registered.map(|(registered, _)| registered.account.as_str()),
        destination,
        memberships: memberships.as_ref().map(<[_; 1]>::as_slice),
    };
    let given = match changes.sign_in(lifetimes, proven).await {
        Ok(given) => given,
        Err(Ended::NotEligible) => return Ok(came.refuse("admin_permission_required")?),
        Err(Ended::Over) => return Ok(came.refuse("authentication_required")?),
        Err(ended) => return Err(ended),
    };
    // No page of ours stands between this answer and the next one, which reads what Auth has of the person. Where
    // that takes too long they are signed in all the same.
    if let Some(position) = theirs.position("identity") {
        have_reached(db, &READ_NEXT, position).await;
    }
    let return_to = match destination {
        Some(destination) => destination.return_to.clone(),
        None if has_ended => check_details(&came.return_to),
        None => came.return_to.clone(),
    };
    let answer = arrived(given, &return_to, came.journey, with.browser)?;
    Ok(came.marked(answer))
}

/// What decides whom a login lets in.
#[derive(Clone, Copy)]
struct Whose<'a> {
    owner: Option<&'a str>,
    linker: Option<&'a Caller>,
    /// Trimmed and in small letters, or empty.
    email: &'a str,
}

async fn whom(
    db: &Pool,
    with: With<'_>,
    identity: &ForAuth<'_>,
    came: &Came,
    profile: &Profile,
    whose: Whose<'_>,
) -> Result<Result<Person, Answer>, Ended> {
    let Whose {
        owner,
        linker,
        email,
    } = whose;
    let refuse = |code| Ok(Err(came.refuse(code)?));
    let contact = (Sort::Email, email);
    let has_email = profile.email.is_some();
    let destination = came.destination.as_ref();
    if destination.is_some_and(Destination::is_workspace) {
        if !has_email || !profile.is_verified {
            return refuse("verified_email_required");
        }
        let Some(known) = reached::find(db, None, contact).await? else {
            return refuse("admin_user_required");
        };
        if owner.is_some_and(|owner| owner != known.id) {
            return refuse("provider_already_linked");
        }
        return Ok(Ok(Person::there(known, owner.is_none())));
    }
    if owner.is_none() && !has_email {
        return refuse("verified_email_required");
    }
    if let Some(user) = owner.or(linker.map(|linker| linker.user_id.as_str())) {
        return match reached::find(db, Some(user), contact).await? {
            Some(known) => Ok(Ok(Person::there(known, owner.is_none()))),
            None => refuse("user_unavailable"),
        };
    }
    if !profile.is_verified {
        return Ok(Err(came.sign_in_first("verified_email_required")?));
    }
    match reached::find(db, None, contact).await? {
        Some(known) => Ok(Ok(Person::there(known, true))),
        None if destination.is_some() => refuse("admin_user_required"),
        None => register(db, with, identity, came, profile, email).await,
    }
}

/// Somebody nobody knows yet. The company says that the address is theirs.
async fn register(
    db: &Pool,
    with: With<'_>,
    identity: &ForAuth<'_>,
    came: &Came,
    profile: &Profile,
    email: &str,
) -> Result<Result<Person, Answer>, Ended> {
    let is_founder = match with.reached.admission.admitted(db, email).await? {
        Ok(is_founder) => is_founder,
        Err(refused) => {
            let code = refused.body["error"]["code"].as_str();
            let code = code.ok_or_else(|| Failed("a refusal without a reason".into()))?;
            return Ok(Err(came.refuse(code)?));
        }
    };
    let name = match profile.name.as_str() {
        "" => called(email),
        name => name,
    };
    let is_asked = came.journey == Journey::Registration;
    let brought = is_asked.then(|| with.browser.agreed(came.provider, &came.state));
    let brought = brought.flatten();
    let Ok(agreed) = with.reached.registering.brought(brought.as_ref())? else {
        return Ok(Err(came.unagreed(with.browser)?));
    };
    let named = Named {
        name,
        given: &profile.given,
        family: &profile.family,
        agreed,
    };
    let registered = identity.register((Sort::Email, email), named, is_founder);
    let registered = match registered.await? {
        Ok(registered) => registered,
        Err(refused) if is_about_consent(&refused) => {
            return Ok(Err(came.unagreed(with.browser)?));
        }
        Err(refused) => {
            let refused = refused_by_identity(refused)?;
            return Ok(Err(match refused.status {
                StatusCode::CONFLICT => came.refuse("identity_conflict")?,
                _ => refused,
            }));
        }
    };
    Ok(Ok(Person {
        id: registered.user.clone(),
        is_active: true,
        is_reached: true,
        is_verified: false,
        is_to_link: true,
        registered: Some((registered, name.to_owned())),
    }))
}

/// `socialLoginLinkFailureCode`
fn why_unlinked(refused: &Answer) -> &'static str {
    match refused.status {
        StatusCode::CONFLICT if refused.body["error"]["code"] == IN_DISPUTE => {
            "provider_link_repair_required"
        }
        StatusCode::CONFLICT => "provider_already_linked",
        _ => "provider_failed",
    }
}

async fn clock(db: &Pool) -> Result<String, Failed> {
    let row = rows::all(db, CLOCK, &[]).await?;
    let now = row.first().and_then(|row| row["now"].as_str());
    Ok(now.ok_or_else(rows::unread)?.to_owned())
}

/// `completeSocialLoginAuthentication`
fn arrived(
    given: Given,
    return_to: &str,
    journey: Journey,
    browser: Browser<'_>,
) -> Result<Answer, Failed> {
    let (name, token, ends, to) = match given {
        Given::Session { told, .. } => {
            let ends = told["session"]["expires_at"].clone();
            let token = told["sessionToken"].clone();
            (SESSION, token, ends, return_to.to_owned())
        }
        Given::Choice { token, told } => {
            let ends = told["selectionExpiresAt"].clone();
            let to = page_of(journey.choice(), return_to);
            (SELECTION, Value::from(token), ends, to)
        }
    };
    let (token, ends) = (token.as_str(), ends.as_str().map(time::parse));
    let (Some(token), Some(Parsed::Ms(ends))) = (token, ends) else {
        return Err(Failed("a sign-in without a token or an end".into()));
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    let now = now.map_or(0, |now| now.as_millis() as i64);
    let mut answer = redirect(&to)?;
    let cookies = [Some((SELECTION, "", 0)), browser.forgets()];
    let own = (name, token, seconds_to(ends, now));
    let cookies = cookies.into_iter().flatten().chain([own]);
    set(&mut answer, cookies, browser.is_secure)?;
    Ok(answer)
}

/// Each by its name, with what it holds and for how many seconds.
fn set<'a>(
    answer: &mut Answer,
    cookies: impl IntoIterator<Item = (&'a str, &'a str, i64)>,
    is_secure: bool,
) -> Result<(), Failed> {
    for (name, value, seconds) in cookies {
        let set = cookie(name, value, seconds, is_secure)?;
        answer.headers.push((header::SET_COOKIE, set));
    }
    Ok(())
}

/// `maxAgeSecondsFromExpiry`
fn seconds_to(ends: i64, now: i64) -> i64 {
    ((ends - now).max(0) + 999) / 1000
}

/// `serializeCookie`
fn cookie(name: &str, value: &str, seconds: i64, is_secure: bool) -> Result<HeaderValue, Failed> {
    let value = coerce::encode_uri_component(value);
    let secure = if is_secure { "; Secure" } else { "" };
    text(&format!(
        "{name}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={seconds}{secure}"
    ))
}

/// For the TypeScript API, which may know the secret of a company that this host was not told. Nothing is stored yet.
fn left() -> Answer {
    changes_only_databases();
    Answer::relayed()
}

/// `redirectToFallback`
fn told(code: &str, journey: Journey, return_to: Option<&str>) -> Result<Answer, Failed> {
    let mut asked = vec![("socialLoginError", code)];
    asked.extend(return_to.map(|to| ("returnTo", to)));
    redirect(&page(journey.page(), &asked))
}

fn page(path: &str, asked: &[(&str, &str)]) -> String {
    let mut form = url::form_urlencoded::Serializer::new(String::new());
    format!("{path}?{}", form.extend_pairs(asked).finish())
}

/// `buildCheckDetailsPath`: the page that asks for the password again and shows what was set up before.
fn check_details(return_to: &str) -> String {
    page_of("/account/check-details", return_to)
}

fn page_of(path: &str, return_to: &str) -> String {
    let return_to = coerce::encode_uri_component(return_to);
    format!("{path}?returnTo={return_to}")
}

/// `createRedirectResponse`. Letters beyond ASCII are escaped, as a browser escapes them in an address.
fn redirect(to: &str) -> Result<Answer, Failed> {
    let escaped = |letter: char| match letter.is_ascii() {
        true => letter.to_string(),
        false => coerce::encode_uri_component(letter.encode_utf8(&mut [0; 4])),
    };
    let to: String = to.chars().map(escaped).collect();
    let mut answer = Answer::text(StatusCode::FOUND, "");
    answer.headers.push((header::LOCATION, text(&to)?));
    let name = HeaderName::from_static("x-remix-reload-document");
    let reloads = HeaderValue::from_static("true");
    answer.headers.push((name, reloads));
    Ok(answer)
}

/// It may be a token, so the failure does not say what it was.
fn text(value: &str) -> Result<HeaderValue, Failed> {
    HeaderValue::from_str(value).map_err(|_| Failed("a header that is no text".into()))
}

fn missing(why: &str) -> Answer {
    Answer::new(StatusCode::NOT_FOUND, json!({ "error": why }))
}

/// Each once, in the order they are set.
fn workspaces(set: Option<&str>) -> Vec<String> {
    let mut workspaces = vec![];
    for one in set.unwrap_or_default().split(',') {
        let one = js::trim(one).to_lowercase();
        if !one.is_empty() && !workspaces.contains(&one) {
            workspaces.push(one);
        }
    }
    workspaces
}

/// `getHostedDomainHint`: Google shows the people of one workspace, or of any.
fn hinted(workspaces: &[String]) -> Option<&str> {
    match workspaces {
        [] => None,
        [one] => Some(one),
        _ => Some("*"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header_of<'a>(answer: &'a Answer, name: &str) -> Vec<&'a str> {
        let of = answer.headers.iter().filter(|(is, _)| *is == name);
        of.map(|(_, value)| value.to_str().unwrap()).collect()
    }

    fn came(journey: Journey, destination: Option<Destination>) -> Came {
        Came {
            provider: GOOGLE,
            state: "social_1".into(),
            journey,
            return_to: "/sell?x=1&y=\u{e9}".into(),
            destination,
            since: None,
        }
    }

    #[test]
    fn whoever_is_refused_is_told_where_they_came_from() {
        for (journey, page) in [
            (Journey::of(None), "/sign-in"),
            (Journey::of(Some("link")), "/sign-in"),
            (Journey::of(Some("admin")), "/sign-in"),
            (Journey::of(Some("registration")), "/register"),
            (Journey::Admin, "/access/sign-in"),
        ] {
            let mut answer = came(journey, None).refuse("provider_failed").unwrap();
            let to = format!("{page}?socialLoginError=provider_failed");
            assert_eq!(header_of(&answer, "location"), [to]);
            assert_eq!(answer.status, StatusCode::FOUND);
            assert_eq!(answer.take_plain().as_deref(), Some(""));
            assert!(header_of(&answer, "cache-control").is_empty());
        }
        let first = came(Journey::SignIn, None);
        let first = first.sign_in_first("verified_email_required").unwrap();
        // The page is asked for within the address that is asked for within the address.
        let to = "/sign-in?socialLoginError=verified_email_required&returnTo=%2Fapi%2Fauth%2Fsocial%2Fgoogle\
            %2Fstart%3Fjourney%3Dlink%26returnTo%3D%252Fsell%253Fx%253D1%2526y%253D%25C3%25A9";
        assert_eq!(header_of(&first, "location"), [to]);
    }

    #[test]
    fn only_the_new_admin_pages_are_told_apart() {
        for (site, marks) in [(Site::Pilot, 1), (Site::Web, 0), (Site::Legacy, 0)] {
            let page = Destination::asked(Some("/access"), site);
            let came = came(Journey::Admin, Some(page));
            let answer = came.refuse("provider_failed").unwrap();
            for name in ["x-auth-admin-pilot-workspace", "cache-control"] {
                assert_eq!(header_of(&answer, name).len(), marks);
            }
        }
    }

    #[test]
    fn what_was_agreed_to_counts_for_the_company_it_was_said_for() {
        fn of(kept: Option<&str>) -> Browser<'_> {
            Browser {
                is_secure: false,
                kept,
            }
        }
        let agreed = |kept: &str| of(Some(kept)).agreed(GOOGLE, "social_1");
        let said = json!({ "affirmed": true });
        assert_eq!(
            agreed(r#"{"for":"google","attempt":"social_1","submission":{"affirmed":true}}"#),
            Some(said)
        );
        for none in [
            "",
            "{",
            "null",
            "[]",
            "\"google\"",
            r#"{"attempt":"social_1","submission":{"affirmed":true}}"#,
            r#"{"for":"facebook","attempt":"social_1","submission":{"affirmed":true}}"#,
            r#"{"for":"google","submission":{"affirmed":true}}"#,
            r#"{"for":"google","attempt":null,"submission":{"affirmed":true}}"#,
            r#"{"for":"google","attempt":"social_2","submission":{"affirmed":true}}"#,
        ] {
            assert_eq!(agreed(none), None, "{none}");
        }
        let silent = r#"{"for":"google","attempt":"social_1"}"#;
        assert_eq!(agreed(silent), Some(Value::Null));
        assert_eq!(of(None).agreed(GOOGLE, "social_1"), None);
        let facebook = r#"{"for":"facebook","attempt":"social_1","submission":1}"#;
        let at_facebook = of(Some(facebook)).agreed("facebook", "social_1");
        assert_eq!(at_facebook, Some(json!(1)));

        let refused = |kept| came(Journey::SignIn, None).unagreed(of(kept)).unwrap();
        let to = "/register?socialLoginError=registration_consent_unavailable&returnTo=%2Fsell%3Fx%3D1%26y%3D%C3%A9";
        let to = [to];
        for (kept, cleared) in [(None, 0), (Some(""), 1), (Some("{"), 1)] {
            let answer = refused(kept);
            assert_eq!(header_of(&answer, "location"), to);
            assert_eq!(header_of(&answer, "set-cookie").len(), cleared);
        }
    }

    #[test]
    fn whoever_arrives_is_given_what_they_are_signed_in_with() {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        let ends = time::iso(now.as_millis() as i64 + 3_600_000).unwrap();
        let session = Given::Session {
            id: "ses_1".into(),
            told: json!({ "sessionToken": "session_1", "session": { "expires_at": ends } }),
        };
        let browser = |is_secure, kept| Browser { is_secure, kept };
        let at = browser(true, Some("{}"));
        let answer = arrived(session, "/caf\u{e9}?x=1", Journey::SignIn, at).unwrap();
        assert_eq!(header_of(&answer, "location"), ["/caf%C3%A9?x=1"]);
        let rest = "Path=/; HttpOnly; SameSite=Lax; Max-Age=";
        let set = [
            format!("chase_sets_account_selection=; {rest}0; Secure"),
            format!("chase_sets_registration_consent=; {rest}0; Secure"),
            format!("chase_sets_session=session_1; {rest}3600; Secure"),
        ];
        assert_eq!(header_of(&answer, "set-cookie"), set);
        for (journey, page) in [
            (Journey::Registration, "/account/select"),
            (Journey::Admin, "/access/account-select"),
        ] {
            let choice = Given::Choice {
                token: "acct_1".into(),
                told: json!({ "selectionExpiresAt": ends }),
            };
            let answer = arrived(choice, "/sell", journey, browser(false, None)).unwrap();
            let to = format!("{page}?returnTo=%2Fsell");
            assert_eq!(header_of(&answer, "location"), [to]);
            let set = format!("chase_sets_account_selection=acct_1; {rest}3600");
            assert_eq!(header_of(&answer, "set-cookie")[1..], [set]);
        }
        let seconds = [(1001, 0), (1000, 0), (0, 5)].map(|(ends, now)| seconds_to(ends, now));
        assert_eq!(seconds, [2, 1, 0]);
    }

    #[test]
    fn a_link_that_was_not_made_says_why() {
        let of = |status, code| why_unlinked(&Answer::refused(status, code, None));
        let (conflict, invalid) = (StatusCode::CONFLICT, StatusCode::BAD_REQUEST);
        assert_eq!(of(conflict, IN_DISPUTE), "provider_link_repair_required");
        assert_eq!(of(conflict, "conflict"), "provider_already_linked");
        assert_eq!(of(invalid, IN_DISPUTE), "provider_failed");
    }

    #[test]
    fn workspaces_are_set_with_commas_between_them() {
        let set = |set| workspaces(Some(set));
        assert_eq!(
            set(" Shop.test,,b.test, shop.test "),
            ["shop.test", "b.test"]
        );
        assert!(workspaces(None).is_empty() && set(" , ").is_empty());
        assert_eq!(hinted(&set("shop.test")), Some("shop.test"));
        assert_eq!(hinted(&set("a.test,b.test")), Some("*"));
        assert_eq!(hinted(&[]), None);
    }
}
