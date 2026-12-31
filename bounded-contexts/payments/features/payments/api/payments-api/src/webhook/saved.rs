//! The payment methods Stripe tells of: one that was saved, or that its customer has no more.
//! `persistProcessorSavedPaymentMethod` of `runtime.ts`, with the statements behind it.

use super::{DONE, IGNORED, Told, Trouble, Work, effects::Effect, name_of};
use crate::{Row, affordances, methods};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Param, Type, append, column, create_id, now,
};
use chase_sets_projection_runner::time;
use chase_sets_stripe::methods::Method;
use serde_json::Value;

/// `SAVE_PAYMENT_CONSENT_TEXT`
pub const CONSENT: &str = "Save this payment method for future Chase Sets checkout and allow Chase Sets to use it for future purchases I approve.";

const SETUP: &str = "\
SELECT account_id, provider_customer_reference, agent_grant_id, consent_id, consent_text
FROM payments_saved_checkout_setup_sessions
WHERE processor_setup_reference = $1";

const SET_UP: &str = "\
UPDATE payments_saved_checkout_setup_sessions
SET processor_status = $2,
    completed_at = COALESCE(completed_at, $3::text::timestamptz),
    updated_at = $3::text::timestamptz
WHERE processor_setup_reference = $1";

const KNOWN: &str = "\
SELECT instrument_id, account_id
FROM payments_saved_checkout_instruments
WHERE provider = 'stripe'
  AND provider_reference = $1";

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
pub(super) struct Saving<'a> {
    pub account: &'a str,
    /// The account's name at Stripe, where the method does not say it.
    pub customer: &'a str,
    pub grant: Option<&'a str>,
    pub consent: Option<&'a str>,
    pub consent_text: Option<&'a str>,
    pub action: &'static str,
}

struct Note<'a> {
    id: String,
    method: &'a str,
    account: &'a str,
    action: &'static str,
    reason: Option<&'a str>,
    at: &'a str,
}

impl Work<'_> {
    /// The end of a setup, and the account it was for.
    async fn set_up(&mut self) -> Result<[Option<String>; 5], Trouble> {
        let event = &self.delivery.event;
        let rows = self
            .db
            .query(SETUP, &[(&event.reference, Type::TEXT)])
            .await?;
        let row = rows.first().ok_or(Trouble::Early(
            "Payment webhook setup session was not found.",
        ))?;
        let mut setup = [const { None }; 5];
        for (at, field) in setup.iter_mut().enumerate() {
            *field = column(row, at)?;
        }
        let account = setup[0].as_deref().unwrap_or_default();
        self.lock(&format!("account:{account}")).await?;
        let of: [Param<'_>; 3] = [
            (&event.reference, Type::TEXT),
            (&event.status, Type::TEXT),
            (&self.delivery.at, Type::TEXT),
        ];
        self.db.execute(SET_UP, &of).await?;
        Ok(setup)
    }

    pub(super) async fn setup_failed(&mut self) -> Result<Told, Trouble> {
        self.set_up().await?;
        Ok(DONE)
    }

    pub(super) async fn method_saved(&mut self) -> Result<Told, Trouble> {
        let [account, customer, grant, consent, consent_text] = self.set_up().await?;
        if let Some(method) = &self.delivery.event.method {
            let account = account.unwrap_or_default();
            let saving = Saving {
                account: &account,
                customer: customer.as_deref().unwrap_or_default(),
                grant: grant.as_deref(),
                consent: consent.as_deref(),
                consent_text: consent_text.as_deref(),
                action: "setup-webhook-saved",
            };
            self.effect = self.save(method, saving).await?;
            self.publish(&account).await?;
        }
        Ok(DONE)
    }

    pub(super) async fn method_detached(&mut self) -> Result<Told, Trouble> {
        let reference = &self.delivery.event.reference;
        let rows = self.db.query(KNOWN, &[(reference, Type::TEXT)]).await?;
        let Some(row) = rows.first() else {
            return Ok(IGNORED);
        };
        let (method, account): (String, String) = (column(row, 0)?, column(row, 1)?);
        self.lock(&format!("account:{account}")).await?;
        let at = &self.delivery.at;
        let of: [Param<'_>; 3] = [
            (&account, Type::TEXT),
            (&method, Type::TEXT),
            (at, Type::TEXT),
        ];
        self.db.execute(REMOVE, &of).await?;
        self.note(Note {
            id: create_id("audit"),
            method: &method,
            account: &account,
            action: "provider-detached",
            reason: Some(&self.delivery.id),
            at,
        })
        .await?;
        self.publish(&account).await?;
        Ok(DONE)
    }

    /// `persistProcessorSavedPaymentMethod`, under the lock of the account. The operation that takes the method from
    /// its customer, where an agent's grant it was saved under has been revoked.
    pub(super) async fn save(
        &mut self,
        method: &Method,
        saving: Saving<'_>,
    ) -> Result<Option<Effect>, Trouble> {
        let account = saving.account;
        let own = self.db.query(OWN, &[(&account, Type::TEXT)]).await?;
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
            Some(grant) => self.revoked(account, grant).await?.map(|at| (grant, at)),
            None => None,
        };
        let at = revoked.as_ref().map_or_else(now, |(_, at)| at.clone());
        let is_removed = revoked.is_some() || !method.is_attached;
        let was_default = known.is_some_and(|(_, _, is_default)| is_default);
        let is_default = revoked.is_none() && (was_default || !has_others);
        let id = match known.filter(|_| revoked.is_some()) {
            Some((id, ..)) => id.to_owned(),
            // `savedInstrumentIdForProviderReference`
            None => name_of("sci", &method.reference),
        };
        let customer = method.customer.as_deref().unwrap_or(saving.customer);
        let readiness = if is_removed { "removed" } else { "ready" };
        let removed_at = is_removed.then_some(&at);
        let of: [Param<'_>; 16] = [
            (&id, Type::TEXT),
            (&account, Type::TEXT),
            (&grant, Type::TEXT),
            (&method.category, Type::TEXT),
            (&customer, Type::TEXT),
            (&method.reference, Type::TEXT),
            (&method.fingerprint, Type::TEXT),
            (&method.label, Type::TEXT),
            (&"off-session-token", Type::TEXT),
            (&readiness, Type::TEXT),
            (&method.redisplay, Type::TEXT),
            (&saving.consent, Type::TEXT),
            (&saving.consent_text, Type::TEXT),
            (&is_default, Type::BOOL),
            (&removed_at, Type::TEXT),
            (&at, Type::TEXT),
        ];
        let saved = self.db.query(SAVE, &of).await?;
        let saved = saved
            .first()
            .ok_or_else(|| Trouble::of("a method has no row"))?;
        let id: &str = column(saved, 0)?;
        let Some((grant, at)) = revoked else {
            let at = now();
            self.note(Note {
                id: create_id("audit"),
                method: id,
                account,
                action: saving.action,
                reason: saving.consent,
                at: &at,
            })
            .await?;
            return Ok(None);
        };
        self.note(Note {
            id: format!("audit_agent_grant_revoked_{grant}_{id}"),
            method: id,
            account,
            action: "agent-grant-revoked",
            reason: Some(grant),
            at: &at,
        })
        .await?;
        let key = format!("payments:revoked-grant-detach:{}", method.reference);
        let of: [Param<'_>; 3] = [
            (&key, Type::TEXT),
            (&account, Type::TEXT),
            (&method.reference, Type::TEXT),
        ];
        self.db.execute(ASK, &of).await?;
        Ok(Some(Effect::Detach { key }))
    }

    /// When the account revoked the grant.
    async fn revoked(&mut self, account: &str, grant: &str) -> Result<Option<String>, Trouble> {
        let of: [Param<'_>; 2] = [(&account, Type::TEXT), (&grant, Type::TEXT)];
        let rows = self.db.query(REVOKED, &of).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let at = time::iso(column(row, 0)?);
        at.map(Some)
            .ok_or_else(|| Trouble::of("a grant was revoked at no time"))
    }

    async fn note(&mut self, note: Note<'_>) -> Result<(), Trouble> {
        let of: [Param<'_>; 6] = [
            (&note.id, Type::TEXT),
            (&note.method, Type::TEXT),
            (&note.account, Type::TEXT),
            (&note.action, Type::TEXT),
            (&note.reason, Type::TEXT),
            (&note.at, Type::TEXT),
        ];
        self.db.execute(NOTE, &of).await?;
        Ok(())
    }

    /// `publishCheckoutAffordances`: tells others what the account can pay with now.
    pub(super) async fn publish(&mut self, account: &str) -> Result<(), Trouble> {
        let at = now();
        let rows: Vec<Row> = methods::saved(self.db, account).await?;
        let methods: Result<Vec<Value>, Failed> = rows.iter().map(affordances::told).collect();
        let events = affordances::payloads(account, methods?, &at).into_iter();
        let events = events.map(|payload| NewEvent {
            kind: affordances::PUBLISHED,
            payload,
            metadata: Value::Null,
        });
        let events: Vec<NewEvent> = events.collect();
        let context = Context {
            for_account_id: account.to_owned(),
            ..super::context()
        };
        let published = Append {
            stream: &affordances::stream(account),
            expected: Expected::Any,
            context: &context,
            events: &events,
        };
        // The answer does not name it, as the incumbent's does not.
        append(self.db, published).await?;
        Ok(())
    }
}
