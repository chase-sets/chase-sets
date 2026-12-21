//! The leased Identity user replay pass, its truncating reset-and-replay
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored user fact becomes the writes of
//! the incumbent `buildUserProjectionHandlers`, with the values node-postgres
//! would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "identity.identity-user-projection";
pub const PROJECTION: &str = "identity-user-projection";
pub const CHECKPOINT: &str = "identity-user-projection:identity:v1";
pub const LEASE: &str = "projection-group:identity.identity-user-projection";
pub const AUTH_METHOD_DISABLED: &str = "identity.user.auth-method-disabled";
pub const AUTH_METHOD_ENABLED: &str = "identity.user.auth-method-enabled";
pub const CONTACT_METHOD_ADDED: &str = "identity.user.contact-method-added";
pub const CONTACT_METHOD_VERIFIED: &str = "identity.user.contact-method-verified";
pub const CREATED: &str = "identity.user.created";
pub const PASSKEY_REGISTERED: &str = "identity.user.passkey-registered";
pub const PASSWORD_CREDENTIAL_ATTACHED: &str = "identity.user.password-credential-attached";
pub const PROFILE_UPDATED: &str = "identity.user.profile-updated";
pub const REACTIVATED: &str = "identity.user.reactivated";
pub const SOCIAL_LOGIN_LINKED: &str = "identity.user.social-login-linked";
pub const SUSPENDED: &str = "identity.user.suspended";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 11] = [
    AUTH_METHOD_DISABLED,
    AUTH_METHOD_ENABLED,
    CONTACT_METHOD_ADDED,
    CONTACT_METHOD_VERIFIED,
    CREATED,
    PASSKEY_REGISTERED,
    PASSWORD_CREDENTIAL_ATTACHED,
    PROFILE_UPDATED,
    REACTIVATED,
    SOCIAL_LOGIN_LINKED,
    SUSPENDED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["identity."];
/// The handlers' `STREAM_PREFIX`, which `extractIdFromStreamId` strips.
pub const USER_STREAM_PREFIX: &str = "identity.user-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "identity_users",
    "identity_user_emails",
    "identity_user_phones",
    "identity_user_social_login_links",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE identity_users, identity_user_emails, identity_user_phones, identity_user_social_login_links";
/// `SIGNAL_USER_ID_LIMIT`: the most user ids one conflict signal names.
pub const SIGNAL_USER_ID_LIMIT: usize = 10;

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "identity",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "user mutation rejected",
    interrupted: "user transaction interrupted",
};

/// `syncUserEmailLookups`: the user's email lookups are cleared first.
pub const EMAIL_DELETE_SQL: &str = r#"DELETE FROM identity_user_emails WHERE user_id = $1"#;
/// `syncUserEmailLookups`: one upsert per email contact method.
pub const EMAIL_SQL: &str = r#"INSERT INTO identity_user_emails (
         email,
         user_id,
         contact_method_id,
         is_verified,
         updated_at
       )
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO UPDATE
       SET user_id = $2,
           contact_method_id = $3,
           is_verified = $4,
           updated_at = $5"#;
/// `syncUserPhoneLookups`: the user's phone lookups are cleared first.
pub const PHONE_DELETE_SQL: &str = r#"DELETE FROM identity_user_phones WHERE user_id = $1"#;
/// `syncUserPhoneLookups`: one upsert per phone contact method.
pub const PHONE_SQL: &str = r#"INSERT INTO identity_user_phones (
         phone,
         user_id,
         contact_method_id,
         is_verified,
         updated_at
       )
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (phone) DO UPDATE
       SET user_id = $2,
           contact_method_id = $3,
           is_verified = $4,
           updated_at = $5"#;
/// The created handler's upsert; the id comes from the payload.
pub const CREATED_SQL: &str = r#"INSERT INTO identity_users (
           user_id,
           display_name,
           given_name,
           family_name,
           primary_email,
           status,
           contact_methods,
           auth_methods,
           password_credential_id,
           passkey_credential_ids,
           social_login_links,
           updated_at
         )
         VALUES ($1, $2, $3, $4, $5, 'active', $6::jsonb, '[]'::jsonb, NULL, '[]'::jsonb, '[]'::jsonb, $7)
         ON CONFLICT (user_id) DO UPDATE
         SET display_name = $2,
             given_name = $3,
             family_name = $4,
             primary_email = $5,
             contact_methods = $6::jsonb,
             updated_at = $7"#;
/// The profile handler's update.
pub const PROFILE_SQL: &str = r#"UPDATE identity_users
         SET display_name = $2,
             given_name = $3,
             family_name = $4,
             updated_at = $5
         WHERE user_id = $1"#;
/// The contact method handlers' read of the stored methods.
pub const CONTACT_METHODS_READ_SQL: &str =
    r#"SELECT contact_methods FROM identity_users WHERE user_id = $1"#;
/// The contact method handlers' write of the changed methods.
pub const CONTACT_METHODS_SQL: &str = r#"UPDATE identity_users
         SET contact_methods = $2::jsonb,
             updated_at = $3
         WHERE user_id = $1"#;
/// The auth method handlers' read of the stored methods.
pub const AUTH_METHODS_READ_SQL: &str =
    r#"SELECT auth_methods FROM identity_users WHERE user_id = $1"#;
/// The auth method handlers' write of the changed methods.
pub const AUTH_METHODS_SQL: &str = r#"UPDATE identity_users
         SET auth_methods = $2::jsonb,
             updated_at = $3
         WHERE user_id = $1"#;
/// The password credential handler's update.
pub const PASSWORD_SQL: &str = r#"UPDATE identity_users
         SET password_credential_id = $2,
             updated_at = $3
         WHERE user_id = $1"#;
/// The passkey handler's read of the stored credential ids.
pub const PASSKEYS_READ_SQL: &str =
    r#"SELECT passkey_credential_ids FROM identity_users WHERE user_id = $1"#;
/// The passkey handler's write of the changed credential ids.
pub const PASSKEYS_SQL: &str = r#"UPDATE identity_users
         SET passkey_credential_ids = $2::jsonb,
             updated_at = $3
         WHERE user_id = $1"#;
/// The social login handler's read of the stored links.
pub const LINKS_READ_SQL: &str =
    r#"SELECT social_login_links FROM identity_users WHERE user_id = $1"#;
/// The social login handler's write of the changed links.
pub const LINKS_SQL: &str = r#"UPDATE identity_users
         SET social_login_links = $2::jsonb,
             updated_at = $3
         WHERE user_id = $1"#;
/// The social login view's upsert, which keeps a row naming another user.
pub const LINK_VIEW_SQL: &str = r#"INSERT INTO identity_user_social_login_links (
           provider_name,
           provider_subject,
           user_id,
           email,
           linked_at,
           updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (provider_name, provider_subject) DO UPDATE
         SET email = EXCLUDED.email,
             linked_at = EXCLUDED.linked_at,
             updated_at = EXCLUDED.updated_at
         WHERE identity_user_social_login_links.user_id = EXCLUDED.user_id
         RETURNING user_id"#;
/// The kept row's owner, read only for the conflict signal.
pub const LINK_OWNER_SQL: &str = r#"SELECT user_id FROM identity_user_social_login_links WHERE provider_name = $1 AND provider_subject = $2"#;
/// The suspended handler's update.
pub const SUSPENDED_SQL: &str = r#"UPDATE identity_users
         SET status = 'suspended',
             updated_at = $2
         WHERE user_id = $1"#;
/// The reactivated handler's update.
pub const REACTIVATED_SQL: &str = r#"UPDATE identity_users
         SET status = 'active',
             updated_at = $2
         WHERE user_id = $1"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// The change a contact method handler makes to the stored methods.
#[derive(Clone, Debug, PartialEq)]
pub enum Contact {
    /// The added handler's method, with the members `JSON.stringify` keeps
    /// (an absent payload member is left out).
    Add(Map<String, Value>),
    /// The verified handler: a stored object method with this id gets the
    /// payload's `verifiedAt`, or loses it when the payload has none.
    Verify {
        id: String,
        verified_at: Option<Value>,
    },
}

/// A stored list of strings the incumbent sorts with `localeCompare`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum List {
    AuthMethods,
    Passkeys,
}

/// The change a handler makes to a sorted list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Sorted {
    /// `[...new Set([...stored, value])]`, sorted.
    Add(String),
    /// The disabled handler's filter, sorted: a string drops each stored
    /// string equal to it; any other value drops none.
    Remove(Option<String>),
}

/// One step of a handler, in the incumbent's order.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    Write(Statement),
    /// Read the stored contact methods, write the changed ones (an update of
    /// no row when the user is unknown), then sync the lookups to them.
    Contacts {
        user_id: String,
        recorded_at: String,
        change: Contact,
    },
    /// Read a stored list, then write the changed, sorted list.
    Sorted {
        list: List,
        user_id: String,
        recorded_at: String,
        change: Sorted,
    },
    /// Read the stored links, write the changed links, then upsert the view
    /// row, reading its owner when the upsert keeps another user's row.
    Link {
        user_id: String,
        recorded_at: String,
        link: Map<String, Value>,
        provider_name: String,
        provider_subject: String,
        /// `normalizeEmail(link.email)`.
        email: String,
        linked_at: Option<String>,
    },
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws (`extractIdFromStreamId` on a stream
    /// outside `identity.user-`, or `normalizeEmail`/`normalizePhoneNumber`
    /// on a value that is not a string), which quarantines the stream.
    Poison(&'static str),
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls.
    ObjectBind(&'static str),
    /// A payload member the domain always records as a string, but which is
    /// not one here. The incumbent's string coercions, prototype reads or
    /// comparator throws are not ported; the group stalls.
    Shape(&'static str),
    /// A stored value this projection never writes (a list that is not an
    /// array, or an element outside its shape); the group stalls.
    Stored(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// JavaScript truthiness of a parsed payload member (undefined is `None`).
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `normalizeEmail`: `value.trim().toLowerCase()`.
pub fn normalize_email(value: &str) -> String {
    js::trim(value).to_lowercase()
}

/// `normalizePhoneNumber`, with JavaScript's `\s` and `\D`.
pub fn normalize_phone(value: &str) -> String {
    let trimmed = js::trim(value);
    if trimmed.is_empty() {
        return String::new();
    }
    let without: String = trimmed
        .chars()
        .filter(|c| !matches!(c, '(' | ')' | '-' | '.') && !js::is_whitespace(*c))
        .collect();
    let digits: String = without.chars().filter(char::is_ascii_digit).collect();
    if without.starts_with('+') {
        return format!("+{digits}");
    }
    if digits.len() == 10 {
        return format!("+1{digits}");
    }
    if digits.len() == 11 && digits.starts_with('1') {
        return format!("+{digits}");
    }
    if digits.is_empty() {
        trimmed.to_owned()
    } else {
        format!("+{digits}")
    }
}

/// A lookup's method type, its delete and upsert, and its normalizer.
type Lookup = (&'static str, &'static str, &'static str, fn(&str) -> String);

/// `syncContactMethodLookups`: clear the user's email lookups and upsert one
/// per email method, then the same for phones. A method is one when it is an
/// object whose `type` is that string; its `value` must be a string, which
/// the incumbent trims (or throws on).
pub fn lookup_writes(
    user_id: &str,
    methods: &[Value],
    recorded_at: &str,
) -> Result<Vec<Statement>, Stop> {
    let lookups: [Lookup; 2] = [
        ("email", EMAIL_DELETE_SQL, EMAIL_SQL, normalize_email),
        ("phone", PHONE_DELETE_SQL, PHONE_SQL, normalize_phone),
    ];
    let mut out = Vec::new();
    for (kind, delete, upsert, normalize) in lookups {
        out.push(Statement {
            sql: delete,
            values: vec![Some(user_id.to_owned())],
        });
        for method in methods {
            let Some(fields) = method.as_object() else {
                continue;
            };
            if fields.get("type").and_then(Value::as_str) != Some(kind) {
                continue;
            }
            let value = match fields.get("value") {
                Some(Value::String(value)) => normalize(value),
                _ => return Err(Stop::Poison("value")),
            };
            out.push(Statement {
                sql: upsert,
                values: vec![
                    Some(value),
                    Some(user_id.to_owned()),
                    bind(fields.get("contactMethodId"), "contactMethodId")?,
                    // `method.verifiedAt !== null`: true when absent too.
                    Some((fields.get("verifiedAt") != Some(&Value::Null)).to_string()),
                    Some(recorded_at.to_owned()),
                ],
            });
        }
    }
    Ok(out)
}

/// The stored list a handler reads: `rows[0]?.column ?? []`.
fn stored_items(stored: Option<&Value>, column: &'static str) -> Result<Vec<Value>, Stop> {
    match stored {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => Ok(items.clone()),
        Some(_) => Err(Stop::Stored(column)),
    }
}

/// The methods a contact handler writes and syncs. Stored methods are what
/// this projection wrote: never null, so no element read throws.
pub fn contacts_after(stored: Option<&Value>, change: &Contact) -> Result<Vec<Value>, Stop> {
    let mut methods = stored_items(stored, "contact_methods")?;
    if methods.iter().any(Value::is_null) {
        return Err(Stop::Stored("contact_methods"));
    }
    match change {
        Contact::Add(method) => methods.push(Value::Object(method.clone())),
        Contact::Verify { id, verified_at } => {
            for method in &mut methods {
                let Value::Object(fields) = method else {
                    continue;
                };
                if fields.get("contactMethodId").and_then(Value::as_str) != Some(id) {
                    continue;
                }
                match verified_at {
                    Some(at) => {
                        fields.insert("verifiedAt".into(), at.clone());
                    }
                    None => {
                        fields.remove("verifiedAt");
                    }
                }
            }
        }
    }
    Ok(methods)
}

/// The list a sorted handler writes: the stored strings changed, then a
/// stable sort by `localeCompare` (`collate`). A stored element that is not
/// a string is refused.
pub fn sorted_after(
    stored: Option<&Value>,
    column: &'static str,
    change: &Sorted,
    collate: &impl Fn(&str, &str) -> Ordering,
) -> Result<Vec<String>, Stop> {
    let current = stored_items(stored, column)?
        .into_iter()
        .map(|item| match item {
            Value::String(s) => Ok(s),
            _ => Err(Stop::Stored(column)),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut next: Vec<String> = match change {
        Sorted::Add(value) => {
            let mut unique: Vec<String> = Vec::new();
            for item in current.into_iter().chain([value.clone()]) {
                if !unique.contains(&item) {
                    unique.push(item);
                }
            }
            unique
        }
        Sorted::Remove(value) => current
            .into_iter()
            .filter(|item| value.as_ref() != Some(item))
            .collect(),
    };
    next.sort_by(|left, right| collate(left, right));
    Ok(next)
}

/// The links the social login handler writes: the stored links other than
/// this provider subject, then the payload itself, stably sorted by
/// `localeCompare` of `providerName:providerSubject`. A stored link that is
/// not an object with string provider members is refused.
pub fn links_after(
    stored: Option<&Value>,
    link: &Map<String, Value>,
    provider_name: &str,
    provider_subject: &str,
    collate: &impl Fn(&str, &str) -> Ordering,
) -> Result<Vec<Value>, Stop> {
    let mut keyed = Vec::new();
    for item in stored_items(stored, "social_login_links")? {
        let names = item.as_object().and_then(|fields| {
            Some((
                fields.get("providerName")?.as_str()?.to_owned(),
                fields.get("providerSubject")?.as_str()?.to_owned(),
            ))
        });
        let Some((name, subject)) = names else {
            return Err(Stop::Stored("social_login_links"));
        };
        if name != provider_name || subject != provider_subject {
            keyed.push((format!("{name}:{subject}"), item));
        }
    }
    keyed.push((
        format!("{provider_name}:{provider_subject}"),
        Value::Object(link.clone()),
    ));
    keyed.sort_by(|left, right| collate(&left.0, &right.0));
    Ok(keyed.into_iter().map(|(_, link)| link).collect())
}

/// `socialLoginLinkKey`: hex SHA-256 of `providerName:trim(providerSubject)`.
pub fn link_key(provider_name: &str, provider_subject: &str) -> String {
    let digest = Sha256::digest(format!("{provider_name}:{}", js::trim(provider_subject)));
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// `reportSocialLoginLinkConflict`'s fields: the provider, the link key and
/// at most ten distinct user ids in default sort order. Never the subject.
pub fn conflict_signal(
    provider_name: &str,
    provider_subject: &str,
    owners: &[String],
    user_id: &str,
) -> Value {
    let mut user_ids: Vec<String> = Vec::new();
    for id in owners.iter().map(String::as_str).chain([user_id]) {
        if !user_ids.iter().any(|seen| seen == id) {
            user_ids.push(id.to_owned());
        }
    }
    js::sort(&mut user_ids);
    user_ids.truncate(SIGNAL_USER_ID_LIMIT);
    json!({
        "providerName": provider_name,
        "linkKey": link_key(provider_name, provider_subject),
        "userIds": user_ids,
    })
}

/// The incumbent's steps for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Vec<Step>>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, data, &row.stream, &row.recorded_at).map(Some)
}

fn write(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Write(Statement { sql, values })
}

fn string_member(data: &Map<String, Value>, name: &'static str) -> Result<String, Stop> {
    match data.get(name) {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(Stop::Shape(name)),
    }
}

/// The steps for a payload object; `recorded_at` is `event.timing.recordedAt`.
/// A handler's throw may come after its first writes, as in the incumbent,
/// whose transaction rolls them back with the quarantine.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    stream: &str,
    recorded_at: &str,
) -> Result<Vec<Step>, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let recorded = || Some(recorded_at.to_owned());
    // extractIdFromStreamId throws on another prefix.
    let user = || {
        stream
            .strip_prefix(USER_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    Ok(match kind {
        CREATED => {
            let user_id = string_member(data, "userId")?;
            let primary_email = data.get("primaryEmail");
            let methods = if truthy(data.get("primaryContactMethod")) {
                vec![data["primaryContactMethod"].clone()]
            } else if let Some(email) = primary_email.filter(|v| truthy(Some(v))) {
                vec![json!({
                    "contactMethodId": format!("{user_id}-primary-email"),
                    "type": "email",
                    "value": email,
                    "verifiedAt": null,
                })]
            } else {
                Vec::new()
            };
            let mut steps = vec![write(
                CREATED_SQL,
                vec![
                    Some(user_id.clone()),
                    member("displayName")?,
                    member("givenName")?,
                    member("familyName")?,
                    member("primaryEmail")?,
                    Some(js::stringify(&Value::Array(methods.clone()))),
                    recorded(),
                ],
            )];
            steps.extend(
                lookup_writes(&user_id, &methods, recorded_at)?
                    .into_iter()
                    .map(Step::Write),
            );
            steps
        }
        PROFILE_UPDATED => {
            let id = user()?;
            vec![write(
                PROFILE_SQL,
                vec![
                    Some(id),
                    member("displayName")?,
                    member("givenName")?,
                    member("familyName")?,
                    recorded(),
                ],
            )]
        }
        CONTACT_METHOD_ADDED => {
            let id = user()?;
            let mut method = Map::new();
            for (key, name) in [
                ("contactMethodId", "contactMethodId"),
                ("type", "contactMethodType"),
                ("value", "value"),
            ] {
                if let Some(value) = data.get(name) {
                    method.insert(key.into(), value.clone());
                }
            }
            method.insert("verifiedAt".into(), Value::Null);
            vec![Step::Contacts {
                user_id: id,
                recorded_at: recorded_at.to_owned(),
                change: Contact::Add(method),
            }]
        }
        CONTACT_METHOD_VERIFIED => {
            let id = user()?;
            vec![Step::Contacts {
                user_id: id,
                recorded_at: recorded_at.to_owned(),
                change: Contact::Verify {
                    id: string_member(data, "contactMethodId")?,
                    verified_at: data.get("verifiedAt").cloned(),
                },
            }]
        }
        AUTH_METHOD_ENABLED | AUTH_METHOD_DISABLED | PASSKEY_REGISTERED => {
            let id = user()?;
            let (list, change) = match kind {
                AUTH_METHOD_ENABLED => (
                    List::AuthMethods,
                    Sorted::Add(string_member(data, "authMethod")?),
                ),
                AUTH_METHOD_DISABLED => (
                    List::AuthMethods,
                    Sorted::Remove(
                        data.get("authMethod")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    ),
                ),
                _ => (
                    List::Passkeys,
                    Sorted::Add(string_member(data, "credentialId")?),
                ),
            };
            vec![Step::Sorted {
                list,
                user_id: id,
                recorded_at: recorded_at.to_owned(),
                change,
            }]
        }
        PASSWORD_CREDENTIAL_ATTACHED => {
            let id = user()?;
            vec![write(
                PASSWORD_SQL,
                vec![Some(id), member("credentialId")?, recorded()],
            )]
        }
        SOCIAL_LOGIN_LINKED => {
            let id = user()?;
            let provider_name = string_member(data, "providerName")?;
            let provider_subject = string_member(data, "providerSubject")?;
            let linked_at = member("linkedAt")?;
            let email = match data.get("email") {
                Some(Value::String(email)) => normalize_email(email),
                _ => return Err(Stop::Poison("email")),
            };
            vec![Step::Link {
                user_id: id,
                recorded_at: recorded_at.to_owned(),
                link: data.clone(),
                provider_name,
                provider_subject,
                email,
                linked_at,
            }]
        }
        SUSPENDED => vec![write(SUSPENDED_SQL, vec![Some(user()?), recorded()])],
        _ => vec![write(REACTIVATED_SQL, vec![Some(user()?), recorded()])],
    })
}
