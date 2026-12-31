//! The payment methods an account saved, as every change of them is stored: `persistProcessorSavedPaymentMethod` and
//! `publishCheckoutAffordances` of `runtime.ts`, with the statements behind them. All of it is done in a transaction
//! that holds the account's lock, but for what is told of the methods, which only needs that lock.

use crate::{Row, affordances, methods, webhook::effects::Effect};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Session, Type, append, column, create_id,
    now,
};
use chase_sets_projection_runner::time;
use chase_sets_stripe::methods::Method;
use serde_json::Value;

/// `SAVE_PAYMENT_CONSENT_TEXT`
pub const CONSENT: &str = "Save this payment method for future Chase Sets checkout and allow Chase Sets to use it for future purchases I approve.";

const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

const SET_UP: &str = "\
UPDATE payments_saved_checkout_setup_sessions
SET processor_status = $2,
    completed_at = COALESCE(completed_at, $3::text::timestamptz),
    updated_at = $3::text::timestamptz
WHERE processor_setup_reference = $1";

const REMOVE: &str = "\
UPDATE payments_saved_checkout_instruments
SET readiness = 'removed',
    is_default = false,
    removed_at = $3::text::timestamptz,
    updated_at = $3::text::timestamptz
WHERE account_id = $1
  AND instrument_id = $2";

const OWN: &str = "\
SELECT provider_reference, instrument_id, agent_grant_id, is_default, readiness
FROM payments_saved_checkout_instruments
WHERE account_id = $1
ORDER BY is_default DESC, readiness ASC, updated_at DESC, instrument_id ASC";

const REVOKED: &str = "\
SELECT floor(extract(epoch FROM revoked_at) * 1000)::int8
FROM payments_revoked_agent_grants
WHERE account_id = $1
  AND agent_grant_id = $2";

const SAVE: &str = "\
WITH cleared_default AS (
  UPDATE payments_saved_checkout_instruments
  SET is_default = false,
      updated_at = $16::text::timestamptz
  WHERE account_id = $2
     AND $14 = true
)
INSERT INTO payments_saved_checkout_instruments (
  instrument_id, account_id, agent_grant_id, payment_method_category, provider,
  provider_customer_reference, provider_reference, provider_fingerprint, display_label,
  confirmation_experience, readiness, allow_redisplay, consent_id, consent_text, is_default,
  removed_at, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, 'stripe', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
  $15::text::timestamptz, $16::text::timestamptz, $16::text::timestamptz
)
ON CONFLICT (provider, provider_reference) DO UPDATE
SET account_id = EXCLUDED.account_id,
    agent_grant_id = EXCLUDED.agent_grant_id,
    payment_method_category = EXCLUDED.payment_method_category,
    provider_customer_reference = EXCLUDED.provider_customer_reference,
    provider_fingerprint = EXCLUDED.provider_fingerprint,
    display_label = EXCLUDED.display_label,
    confirmation_experience = EXCLUDED.confirmation_experience,
    readiness = EXCLUDED.readiness,
    allow_redisplay = EXCLUDED.allow_redisplay,
    consent_id = COALESCE(EXCLUDED.consent_id, payments_saved_checkout_instruments.consent_id),
    consent_text = COALESCE(EXCLUDED.consent_text, payments_saved_checkout_instruments.consent_text),
    is_default = EXCLUDED.is_default,
    removed_at = EXCLUDED.removed_at,
    updated_at = EXCLUDED.updated_at
RETURNING instrument_id";

const NOTE: &str = "\
INSERT INTO payments_saved_checkout_instrument_audit (
  audit_id, instrument_id, account_id, action, reason, performed_by_account_id, created_at
) VALUES ($1, $2, $3, $4, $5, $3, $6::text::timestamptz)
ON CONFLICT (audit_id) DO NOTHING";

const ASK: &str = "\
INSERT INTO payments_provider_operations (
  operation_key, provider_name, operation_kind, account_id, payment_id, idempotency_key,
  provider_object_reference, status, created_at, updated_at, creation_protocol
) VALUES ($1, 'stripe', 'revoked-grant-detach', $2, NULL, $1, $3, 'pending', now(), now(), NULL)
ON CONFLICT (operation_key) DO NOTHING";

/// For whom a method is saved, and what they agreed to.
pub struct Saving<'a> {
    pub account: &'a str,
    /// The account's name at Stripe, where the method does not say it.
    pub customer: &'a str,
    pub grant: Option<&'a str>,
    pub consent: Option<&'a str>,
    pub consent_text: Option<&'a str>,
    pub action: &'static str,
}

/// A method as it is stored.
pub struct Kept<'a> {
    pub id: &'a str,
    pub account: &'a str,
    pub grant: Option<&'a str>,
    pub method: &'a Method,
    pub customer: Option<&'a str>,
    pub fingerprint: Option<&'a str>,
    pub confirmation: &'a str,
    pub consent: Option<&'a str>,
    pub consent_text: Option<&'a str>,
    pub is_default: bool,
    /// When it was removed, if it cannot be used.
    pub removed_at: Option<&'a str>,
    pub at: &'a str,
}

pub struct Note<'a> {
    pub id: String,
    pub method: &'a str,
    pub account: &'a str,
    pub action: &'static str,
    pub reason: Option<&'a str>,
    pub at: &'a str,
}

/// Held until the transaction ends, by everybody who changes what has this name.
pub async fn lock(db: &mut Session, name: &str) -> Result<(), DbError> {
    let name = format!("payments:{name}");
    db.query(LOCK, &[(&name, Type::TEXT)]).await?;
    Ok(())
}

/// The lock of everybody who changes an account's methods.
pub async fn lock_account(db: &mut Session, account: &str) -> Result<(), DbError> {
    lock(db, &format!("account:{account}")).await
}

/// How a setup ended that has this name at Stripe.
pub async fn set_up(
    db: &mut Session,
    reference: &str,
    status: &str,
    at: &str,
) -> Result<(), DbError> {
    let of: [Param<'_>; 3] = [
        (&reference, Type::TEXT),
        (&status, Type::TEXT),
        (&at, Type::TEXT),
    ];
    db.execute(SET_UP, &of).await?;
    Ok(())
}

pub async fn remove(
    db: &mut Session,
    account: &str,
    method: &str,
    at: &str,
) -> Result<(), DbError> {
    let of: [Param<'_>; 3] = [
        (&account, Type::TEXT),
        (&method, Type::TEXT),
        (&at, Type::TEXT),
    ];
    db.execute(REMOVE, &of).await?;
    Ok(())
}

pub async fn note(db: &mut Session, note: Note<'_>) -> Result<(), DbError> {
    let of: [Param<'_>; 6] = [
        (&note.id, Type::TEXT),
        (&note.method, Type::TEXT),
        (&note.account, Type::TEXT),
        (&note.action, Type::TEXT),
        (&note.reason, Type::TEXT),
        (&note.at, Type::TEXT),
    ];
    db.execute(NOTE, &of).await?;
    Ok(())
}

/// `upsertSavedCheckoutInstrument`. The name the method has here.
pub async fn keep(db: &mut Session, kept: &Kept<'_>) -> Result<String, Failed> {
    let Kept { method, .. } = kept;
    let readiness = match kept.removed_at {
        Some(_) => "removed",
        None => "ready",
    };
    let of: [Param<'_>; 16] = [
        (&kept.id, Type::TEXT),
        (&kept.account, Type::TEXT),
        (&kept.grant, Type::TEXT),
        (&method.category, Type::TEXT),
        (&kept.customer, Type::TEXT),
        (&method.reference, Type::TEXT),
        (&kept.fingerprint, Type::TEXT),
        (&method.label, Type::TEXT),
        (&kept.confirmation, Type::TEXT),
        (&readiness, Type::TEXT),
        (&method.redisplay, Type::TEXT),
        (&kept.consent, Type::TEXT),
        (&kept.consent_text, Type::TEXT),
        (&kept.is_default, Type::BOOL),
        (&kept.removed_at, Type::TEXT),
        (&kept.at, Type::TEXT),
    ];
    let rows = db.query(SAVE, &of).await?;
    let row = rows.first();
    let row = row.ok_or_else(|| Failed("a method that was saved has no row".into()))?;
    Ok(column(row, 0)?)
}

/// `persistProcessorSavedPaymentMethod`. The name the method has here, and what takes it from its customer again, where
/// an agent's grant it was saved under has been revoked.
pub async fn save(
    db: &mut Session,
    method: &Method,
    saving: Saving<'_>,
) -> Result<(String, Option<Effect>), Failed> {
    let account = saving.account;
    let own = db.query(OWN, &[(&account, Type::TEXT)]).await?;
    let (mut known, mut has_others) = (None, false);
    for row in &own {
        let (reference, readiness): (Option<&str>, &str) = (column(row, 0)?, column(row, 4)?);
        if reference != Some(&method.reference) {
            has_others |= readiness != "removed";
        } else if known.is_none() {
            let (id, grant): (&str, Option<&str>) = (column(row, 1)?, column(row, 2)?);
            let is_default: bool = column(row, 3)?;
            known = Some((id, grant, is_default));
        }
    }
    let grant = saving.grant.or(known.and_then(|(_, grant, _)| grant));
    let revoked = match grant.filter(|grant| !grant.is_empty()) {
        Some(grant) => revoked(db, account, grant).await?.map(|at| (grant, at)),
        None => None,
    };
    let at = revoked.as_ref().map_or_else(now, |(_, at)| at.clone());
    let is_removed = revoked.is_some() || !method.is_attached;
    let was_default = known.is_some_and(|(_, _, is_default)| is_default);
    let id = match known.filter(|_| revoked.is_some()) {
        Some((id, ..)) => id.to_owned(),
        // `savedInstrumentIdForProviderReference`
        None => name_of("sci", &method.reference),
    };
    let kept = Kept {
        id: &id,
        account,
        grant,
        method,
        customer: Some(method.customer.as_deref().unwrap_or(saving.customer)),
        fingerprint: method.fingerprint.as_deref(),
        confirmation: "off-session-token",
        consent: saving.consent,
        consent_text: saving.consent_text,
        is_default: revoked.is_none() && (was_default || !has_others),
        removed_at: is_removed.then_some(at.as_str()),
        at: &at,
    };
    let id = keep(db, &kept).await?;
    let Some((grant, at)) = revoked else {
        let entry = Note {
            id: create_id("audit"),
            method: &id,
            account,
            action: saving.action,
            reason: saving.consent,
            at: &now(),
        };
        note(db, entry).await?;
        return Ok((id, None));
    };
    let entry = Note {
        id: format!("audit_agent_grant_revoked_{grant}_{id}"),
        method: &id,
        account,
        action: "agent-grant-revoked",
        reason: Some(grant),
        at: &at,
    };
    note(db, entry).await?;
    let key = format!("payments:revoked-grant-detach:{}", method.reference);
    let of: [Param<'_>; 3] = [
        (&key, Type::TEXT),
        (&account, Type::TEXT),
        (&method.reference, Type::TEXT),
    ];
    db.execute(ASK, &of).await?;
    Ok((id, Some(Effect::Detach { key })))
}

/// When the account revoked the grant.
async fn revoked(db: &mut Session, account: &str, grant: &str) -> Result<Option<String>, Failed> {
    let of: [Param<'_>; 2] = [(&account, Type::TEXT), (&grant, Type::TEXT)];
    let rows = db.query(REVOKED, &of).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let at = time::iso(column(row, 0)?);
    at.map(Some)
        .ok_or_else(|| Failed("a grant was revoked at no time".into()))
}

/// `publishCheckoutAffordances`: tells others what the account can pay with now. No answer names these events, as in
/// TypeScript. `context` is whoever changed the methods.
pub async fn publish(db: &mut Session, context: &Context, account: &str) -> Result<(), Failed> {
    let events = published(db, account).await?;
    let context = Context {
        for_account_id: account.to_owned(),
        ..context.clone()
    };
    let published = Append {
        stream: &affordances::stream(account),
        expected: Expected::Any,
        context: &context,
        events: &events,
    };
    append(db, published).await?;
    Ok(())
}

/// What `publish` stores.
pub async fn published(db: &mut Session, account: &str) -> Result<Vec<NewEvent>, Failed> {
    let at = now();
    let rows: Vec<Row> = methods::saved(db, account).await?;
    let methods: Result<Vec<Value>, Failed> = rows.iter().map(affordances::told).collect();
    let events = affordances::payloads(account, methods?, &at).into_iter();
    let events = events.map(|payload| NewEvent {
        kind: affordances::PUBLISHED,
        payload,
        metadata: Value::Null,
    });
    Ok(events.collect())
}

/// What is named after something at Stripe.
pub fn name_of(prefix: &str, reference: &str) -> String {
    let words = reference.split(|c: char| !c.is_ascii_alphanumeric());
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    format!("{prefix}_{}", words.join("_"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_named_after_stripe_s_name_has_only_letters_and_digits() {
        for (reference, name) in [
            ("pm_1ABC", "sci_pm_1ABC"),
            ("pm-1..2", "sci_pm_1_2"),
            ("_pm_1_", "sci_pm_1"),
        ] {
            assert_eq!(name_of("sci", reference), name);
        }
    }
}
