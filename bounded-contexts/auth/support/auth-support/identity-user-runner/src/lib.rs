//! The leased Auth identity user projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored Identity user fact becomes the statements of the
//! incumbent `buildAuthIdentityUserProjectionHandlers`, as its helpers render
//! them, with the values node-postgres would bind. See the README for what it
//! does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "auth.identity-user-projection";
pub const PROJECTION: &str = "auth-identity-user-projection";
pub const CHECKPOINT: &str = "auth-identity-user-projection:identity:v1";
pub const LEASE: &str = "projection-group:auth.auth-identity-user-projection";
pub const CREATED: &str = "identity.user.created";
pub const PROFILE_UPDATED: &str = "identity.user.profile-updated";
pub const CONTACT_METHOD_ADDED: &str = "identity.user.contact-method-added";
pub const CONTACT_METHOD_VERIFIED: &str = "identity.user.contact-method-verified";
pub const AUTH_METHOD_ENABLED: &str = "identity.user.auth-method-enabled";
pub const PASSWORD_CREDENTIAL_ATTACHED: &str = "identity.user.password-credential-attached";
pub const PASSKEY_REGISTERED: &str = "identity.user.passkey-registered";
pub const SOCIAL_LOGIN_LINKED: &str = "identity.user.social-login-linked";
pub const SUSPENDED: &str = "identity.user.suspended";
pub const REACTIVATED: &str = "identity.user.reactivated";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 10] = [
    CREATED,
    PROFILE_UPDATED,
    CONTACT_METHOD_ADDED,
    CONTACT_METHOD_VERIFIED,
    AUTH_METHOD_ENABLED,
    PASSWORD_CREDENTIAL_ATTACHED,
    PASSKEY_REGISTERED,
    SOCIAL_LOGIN_LINKED,
    SUSPENDED,
    REACTIVATED,
];
/// The group's `ownedTables`. Its reset is replay-only. The handlers also
/// write `auth_identity_user_social_login_links`, which no group owns.
pub const OWNED_TABLES: &[&str] = &[
    "auth_identity_users",
    "auth_identity_user_emails",
    "auth_identity_user_phones",
];
/// `extractIdFromStreamId(event.streamId, "identity.user-")`.
pub const USER_STREAM_PREFIX: &str = "identity.user-";
/// `SOCIAL_LOGIN_LINK_CONFLICT_USER_ID_LIMIT`.
pub const SIGNAL_USER_ID_LIMIT: usize = 10;

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "auth",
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
    rejected: "auth identity user mutation rejected",
    interrupted: "auth identity user transaction interrupted",
};

/// The created handler's `upsertRow`.
pub const CREATED_SQL: &str = r#"INSERT INTO auth_identity_users (user_id, display_name, given_name, family_name, primary_email, status, contact_methods, auth_methods, password_credential_id, passkey_credential_ids, social_login_links, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10::jsonb, $11::jsonb, $12) ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name, given_name = EXCLUDED.given_name, family_name = EXCLUDED.family_name, primary_email = EXCLUDED.primary_email, status = EXCLUDED.status, contact_methods = EXCLUDED.contact_methods, updated_at = EXCLUDED.updated_at"#;
/// The profile handler's `updateRow`.
pub const PROFILE_SQL: &str = r#"UPDATE auth_identity_users SET display_name = $1, given_name = $2, family_name = $3, updated_at = $4 WHERE user_id = $5"#;
/// The added handler's `appendJsonbArrayElement`, returning the methods.
pub const CONTACT_ADDED_SQL: &str = r#"UPDATE auth_identity_users SET contact_methods = contact_methods || jsonb_build_array($1::jsonb), updated_at = $2 WHERE user_id = $3 RETURNING contact_methods"#;
/// The verified handler's `patchJsonbArrayElement`, returning the methods.
pub const CONTACT_VERIFIED_SQL: &str = r#"UPDATE auth_identity_users SET contact_methods = (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.ordinal), '[]'::jsonb) FROM (SELECT CASE
       WHEN candidate.value #>> '{contactMethodId}' = $1 THEN candidate.value || $2::jsonb
       ELSE candidate.value
     END AS value,
     candidate.ordinal
     FROM jsonb_array_elements(contact_methods) WITH ORDINALITY AS candidate(value, ordinal)) AS projected(value, ordinal)), updated_at = $3 WHERE user_id = $4 RETURNING contact_methods"#;
/// The auth method handler's unique, text-ordered `appendJsonbArrayElement`.
pub const AUTH_METHOD_SQL: &str = r#"UPDATE auth_identity_users SET auth_methods = (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.value #>> '{}' ASC), '[]'::jsonb) FROM (SELECT candidate.value, MIN(candidate.ordinal) AS ordinal
               FROM jsonb_array_elements(auth_methods || jsonb_build_array($1::jsonb)) WITH ORDINALITY AS candidate(value, ordinal)
               GROUP BY candidate.value) AS projected(value, ordinal)), updated_at = $2 WHERE user_id = $3"#;
/// The password credential handler's `updateRow`.
pub const PASSWORD_SQL: &str = r#"UPDATE auth_identity_users SET password_credential_id = $1, updated_at = $2 WHERE user_id = $3"#;
/// The passkey handler's unique, text-ordered `appendJsonbArrayElement`.
pub const PASSKEY_SQL: &str = r#"UPDATE auth_identity_users SET passkey_credential_ids = (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.value #>> '{}' ASC), '[]'::jsonb) FROM (SELECT candidate.value, MIN(candidate.ordinal) AS ordinal
               FROM jsonb_array_elements(passkey_credential_ids || jsonb_build_array($1::jsonb)) WITH ORDINALITY AS candidate(value, ordinal)
               GROUP BY candidate.value) AS projected(value, ordinal)), updated_at = $2 WHERE user_id = $3"#;
/// The social login handler's `replaceJsonbArrayElement`.
pub const LINKS_SQL: &str = r#"UPDATE auth_identity_users SET social_login_links = (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.value #>> '{providerName}' ASC, projected.value #>> '{providerSubject}' ASC), '[]'::jsonb) FROM (SELECT candidate.value, candidate.ordinal
     FROM jsonb_array_elements(social_login_links) WITH ORDINALITY AS candidate(value, ordinal)
     WHERE NOT ((candidate.value #>> '{providerName}' = $1) AND (candidate.value #>> '{providerSubject}' = $2))
     UNION ALL
     SELECT $3::jsonb AS value, 2147483647 AS ordinal) AS projected(value, ordinal)), updated_at = $4 WHERE user_id = $5"#;
/// The social login view's upsert, which keeps a row naming another user.
pub const LINK_VIEW_SQL: &str = r#"INSERT INTO auth_identity_user_social_login_links
           (provider_name, provider_subject, user_id, email, linked_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (provider_name, provider_subject) DO UPDATE
         SET email = EXCLUDED.email, linked_at = EXCLUDED.linked_at, updated_at = EXCLUDED.updated_at
         WHERE auth_identity_user_social_login_links.user_id = EXCLUDED.user_id
         RETURNING user_id"#;
/// The kept row's owner, read only for the conflict signal.
pub const LINK_OWNER_SQL: &str = r#"SELECT user_id FROM auth_identity_user_social_login_links WHERE provider_name = $1 AND provider_subject = $2"#;
/// Suspended and reactivated, as `transitionStatus` renders them.
pub const STATUS_SQL: &str =
    r#"UPDATE auth_identity_users SET status = $1, updated_at = $2 WHERE user_id = $3"#;
/// `syncUserEmailLookups`: the user's email lookups are cleared first.
pub const EMAIL_DELETE_SQL: &str = r#"DELETE FROM auth_identity_user_emails WHERE user_id = $1"#;
/// `syncUserPhoneLookups`: the user's phone lookups are cleared first.
pub const PHONE_DELETE_SQL: &str = r#"DELETE FROM auth_identity_user_phones WHERE user_id = $1"#;
/// `syncUserEmailLookups`'s upsert as the incumbent renders it for one row.
/// It sends every row in one statement; this port sends the same rows one
/// statement each, in the same order, as the shared handler prepares only
/// fixed text. The rows have distinct keys, so the rows written are the same.
pub const EMAIL_SQL: &str = r#"INSERT INTO auth_identity_user_emails (
       email,
       user_id,
       contact_method_id,
       is_verified,
       updated_at
     )
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (email) DO UPDATE
     SET user_id = EXCLUDED.user_id,
         contact_method_id = EXCLUDED.contact_method_id,
         is_verified = EXCLUDED.is_verified,
         updated_at = EXCLUDED.updated_at"#;
/// `syncUserPhoneLookups`'s upsert for one row, sent as the email rows are.
pub const PHONE_SQL: &str = r#"INSERT INTO auth_identity_user_phones (
       phone,
       user_id,
       contact_method_id,
       is_verified,
       updated_at
     )
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (phone) DO UPDATE
     SET user_id = EXCLUDED.user_id,
         contact_method_id = EXCLUDED.contact_method_id,
         is_verified = EXCLUDED.is_verified,
         updated_at = EXCLUDED.updated_at"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

impl Statement {
    pub fn new(sql: &'static str, values: Vec<Option<String>>) -> Self {
        Self { sql, values }
    }
}

/// One step of a handler, in the incumbent's order.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    Write(Statement),
    /// Run a contact method update that returns the stored methods, then
    /// sync the lookups to the returned methods (none when no row matched).
    Contacts {
        update: Statement,
        user_id: String,
        recorded_at: String,
    },
    /// Upsert the social login view row and, when the upsert keeps another
    /// user's row, read its owner for the conflict signal.
    Link {
        view: Statement,
        user_id: String,
        provider_name: String,
        provider_subject: String,
    },
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws (`extractIdFromStreamId` on a stream
    /// outside `identity.user-`, a normalizer on a value that is not a
    /// string, or a property read of a null method), which quarantines the
    /// stream.
    Poison(&'static str),
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls.
    ObjectBind(&'static str),
    /// A member the domain always records as a string but which is not one
    /// here, used where the incumbent coerces or trims it; the group stalls.
    Shape(&'static str),
    /// A stored value this projection never writes (returned methods that
    /// are not an array); the group stalls.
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

/// `JSON.stringify(value)` bound to a `jsonb` cast: undefined is SQL NULL.
/// PostgreSQL parses the text, so member order does not matter.
pub fn json_bind(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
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

/// `normalizeAuthEmail`: `value.trim().toLowerCase()`.
pub fn normalize_email(value: &str) -> String {
    js::trim(value).to_lowercase()
}

/// `normalizeAuthPhoneNumber`, with JavaScript's `\s` and `\D`.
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

/// One `buildContactMethodLookupRows` row before its binds.
struct LookupRow<'a> {
    value: String,
    method: &'a Map<String, Value>,
}

/// A lookup's method type, its delete, its upsert and its normalizer.
type Lookup = (&'static str, &'static str, &'static str, fn(&str) -> String);

/// `syncContactMethodLookups`: clear the user's email lookups and upsert one
/// row per normalized email, then the same for phones.
/// `buildContactMethodLookupRows` keeps the last method for each value, in
/// the order of that last method. Every method's `type` is read, so a null
/// method throws; a method of the type whose `value` is not a string throws
/// in its normalizer. Both throws precede any bind this port refuses, as
/// every row is built before it is bound.
pub fn lookup_writes(
    user_id: &str,
    methods: &[Value],
    recorded_at: &str,
) -> Result<Vec<Statement>, Stop> {
    let lookups: [Lookup; 2] = [
        ("email", EMAIL_DELETE_SQL, EMAIL_SQL, normalize_email),
        ("phone", PHONE_DELETE_SQL, PHONE_SQL, normalize_phone),
    ];
    let mut built = Vec::new();
    for (kind, delete, upsert, normalize) in lookups {
        let mut rows: Vec<LookupRow<'_>> = Vec::new();
        for method in methods {
            let fields = match method {
                Value::Null => return Err(Stop::Poison("contactMethods")),
                Value::Object(fields) => fields,
                // `method.type` of any other value is undefined.
                _ => continue,
            };
            if fields.get("type").and_then(Value::as_str) != Some(kind) {
                continue;
            }
            let value = match fields.get("value") {
                Some(Value::String(value)) => normalize(value),
                _ => return Err(Stop::Poison("value")),
            };
            rows.retain(|row| row.value != value);
            rows.push(LookupRow {
                value,
                method: fields,
            });
        }
        built.push((delete, upsert, rows));
    }
    let mut out = Vec::new();
    for (delete, upsert, rows) in built {
        out.push(Statement::new(delete, vec![Some(user_id.to_owned())]));
        for row in rows {
            out.push(Statement::new(
                upsert,
                vec![
                    Some(row.value),
                    Some(user_id.to_owned()),
                    bind(row.method.get("contactMethodId"), "contactMethodId")?,
                    // `method.verifiedAt !== null`: true when absent too.
                    Some((row.method.get("verifiedAt") != Some(&Value::Null)).to_string()),
                    Some(recorded_at.to_owned()),
                ],
            ));
        }
    }
    Ok(out)
}

/// `createHash("sha256").update(`${providerName}:${providerSubject.trim()}`)`.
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

fn string_member(data: &Map<String, Value>, name: &'static str) -> Result<String, Stop> {
    match data.get(name) {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(Stop::Shape(name)),
    }
}

/// The steps for a payload object; `recorded_at` is `event.timing.recordedAt`.
/// A handler's throw may come after its first writes, as in the incumbent,
/// whose transaction rolls them back with the quarantine, so each throw is
/// found before any bind this port refuses.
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
    let write =
        |sql: &'static str, values: Vec<Option<String>>| Step::Write(Statement::new(sql, values));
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
            let lookups = lookup_writes(&user_id, &methods, recorded_at)?;
            let mut steps = vec![write(
                CREATED_SQL,
                vec![
                    Some(user_id),
                    member("displayName")?,
                    member("givenName")?,
                    member("familyName")?,
                    member("primaryEmail")?,
                    Some("active".to_owned()),
                    Some(js::stringify(&Value::Array(methods))),
                    Some("[]".to_owned()),
                    None,
                    Some("[]".to_owned()),
                    Some("[]".to_owned()),
                    recorded(),
                ],
            )];
            steps.extend(lookups.into_iter().map(Step::Write));
            steps
        }
        PROFILE_UPDATED => {
            let id = user()?;
            vec![write(
                PROFILE_SQL,
                vec![
                    member("displayName")?,
                    member("givenName")?,
                    member("familyName")?,
                    recorded(),
                    Some(id),
                ],
            )]
        }
        CONTACT_METHOD_ADDED => {
            let id = user()?;
            // `JSON.stringify` leaves out an absent payload member.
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
                update: Statement::new(
                    CONTACT_ADDED_SQL,
                    vec![
                        Some(js::stringify(&Value::Object(method))),
                        recorded(),
                        Some(id.clone()),
                    ],
                ),
                user_id: id,
                recorded_at: recorded_at.to_owned(),
            }]
        }
        CONTACT_METHOD_VERIFIED => {
            let id = user()?;
            let mut patch = Map::new();
            if let Some(at) = data.get("verifiedAt") {
                patch.insert("verifiedAt".into(), at.clone());
            }
            vec![Step::Contacts {
                update: Statement::new(
                    CONTACT_VERIFIED_SQL,
                    vec![
                        member("contactMethodId")?,
                        Some(js::stringify(&Value::Object(patch))),
                        recorded(),
                        Some(id.clone()),
                    ],
                ),
                user_id: id,
                recorded_at: recorded_at.to_owned(),
            }]
        }
        AUTH_METHOD_ENABLED | PASSKEY_REGISTERED => {
            let id = user()?;
            let (sql, name) = if kind == AUTH_METHOD_ENABLED {
                (AUTH_METHOD_SQL, "authMethod")
            } else {
                (PASSKEY_SQL, "credentialId")
            };
            vec![write(
                sql,
                vec![json_bind(data.get(name)), recorded(), Some(id)],
            )]
        }
        PASSWORD_CREDENTIAL_ATTACHED => {
            let id = user()?;
            vec![write(
                PASSWORD_SQL,
                vec![member("credentialId")?, recorded(), Some(id)],
            )]
        }
        SOCIAL_LOGIN_LINKED => {
            let id = user()?;
            // normalizeAuthEmail throws on anything but a string, after the
            // links update, which the quarantine rolls back.
            let email = match data.get("email") {
                Some(Value::String(email)) => normalize_email(email),
                _ => return Err(Stop::Poison("email")),
            };
            let provider_name = string_member(data, "providerName")?;
            let provider_subject = string_member(data, "providerSubject")?;
            let linked_at = member("linkedAt")?;
            vec![
                write(
                    LINKS_SQL,
                    vec![
                        Some(provider_name.clone()),
                        Some(provider_subject.clone()),
                        Some(js::stringify(&Value::Object(data.clone()))),
                        recorded(),
                        Some(id.clone()),
                    ],
                ),
                Step::Link {
                    view: Statement::new(
                        LINK_VIEW_SQL,
                        vec![
                            Some(provider_name.clone()),
                            Some(provider_subject.clone()),
                            Some(id.clone()),
                            Some(email),
                            linked_at,
                            recorded(),
                        ],
                    ),
                    user_id: id,
                    provider_name,
                    provider_subject,
                },
            ]
        }
        SUSPENDED | REACTIVATED => {
            let status = if kind == SUSPENDED {
                "suspended"
            } else {
                "active"
            };
            vec![write(
                STATUS_SQL,
                vec![Some(status.to_owned()), recorded(), Some(user()?)],
            )]
        }
        _ => unreachable!("plan filters the subscription's types"),
    })
}
