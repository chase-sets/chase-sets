//! How often a card was declined lately: `record` of `card-decline-store.ts`. A card is known by a digest of what is
//! the same for it, whoever pays with it.

use super::{Delivery, Trouble};
use crate::digest;
use chase_sets_api_mounts::Limit;
use chase_sets_event_store::{DbError, Param, Pool, Session, Type, column, now};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use chase_sets_stripe::events::Happened;
use serde_json::json;

pub(crate) const SURFACE: &str = "payments.card-decline.fingerprint";
/// `rateLimitEnvKey` of the surface.
pub const KEY: &str = "PAYMENTS_CARD_DECLINE_FINGERPRINT";
pub const USUAL: Limit = Limit {
    max: 5,
    window_ms: 60 * 60 * 1000,
    disabled: false,
};

const RECEIVE: &str = "\
INSERT INTO payments_card_decline_events (processor_name, event_id, facts_digest)
VALUES ('stripe', $1, $2) ON CONFLICT (processor_name, event_id) DO NOTHING";

const RECEIVED: &str = "\
SELECT facts_digest FROM payments_card_decline_events WHERE processor_name = 'stripe' AND event_id = $1";

const COUNT: &str = "\
INSERT INTO payments_card_decline_counters (fingerprint_digest, decline_count, reset_at)
VALUES ($1, 1, $3::text::timestamptz)
ON CONFLICT (fingerprint_digest) DO UPDATE SET
  decline_count = CASE WHEN payments_card_decline_counters.reset_at <= $2::text::timestamptz THEN 1 ELSE payments_card_decline_counters.decline_count + 1 END,
  reset_at = CASE WHEN payments_card_decline_counters.reset_at <= $2::text::timestamptz THEN $3::text::timestamptz ELSE payments_card_decline_counters.reset_at END
RETURNING decline_count";

const DECLINED: &str = "\
SELECT decline_count, floor(extract(epoch FROM reset_at) * 1000)::int8
FROM payments_card_decline_counters
WHERE fingerprint_digest = $1";

const FORGET: &str = "\
DELETE FROM payments_card_decline_counters WHERE fingerprint_digest IN (
  SELECT fingerprint_digest FROM payments_card_decline_counters WHERE reset_at <= $1::text::timestamptz
  ORDER BY reset_at, fingerprint_digest LIMIT 100 FOR UPDATE SKIP LOCKED
)";

/// The card that was declined, and all that the delivery says of it, as digests.
fn declined(delivery: &Delivery) -> Option<(String, String)> {
    let event = &delivery.event;
    let method = event.method.as_ref();
    let method = method.filter(|method| method.category == "card")?;
    let card = method.fingerprint.as_deref().map(js::trim);
    let card = card.filter(|card| event.happened == Happened::Failed && !card.is_empty())?;
    let card = digest(card);
    let facts = json!([
        event.happened.as_str(),
        event.kind.as_str(),
        event.reference,
        event.payment,
        event.status,
        event.failure_code,
        event.failure_message,
        delivery.at,
        card,
    ]);
    let facts = digest(&js::stringify(&facts));
    Some((card, facts))
}

/// `check`: the seconds until a card may be tried again. None for one that was not declined too often.
pub(crate) async fn check(db: &Pool, card: &str, limit: Limit) -> Result<Option<i64>, DbError> {
    let card = js::trim(card);
    if card.is_empty() || limit.disabled {
        return Ok(None);
    }
    let now = match time::parse(&now()) {
        Parsed::Ms(now) => now,
        Parsed::NaN | Parsed::Unknown => i64::MAX,
    };
    let mut db = db.session().await?;
    let found = db.query(DECLINED, &[(&digest(card), Type::TEXT)]).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    let (count, until): (i32, i64) = (column(row, 0)?, column(row, 1)?);
    let left = until.saturating_sub(now);
    if left <= 0 || i64::from(count) < i64::from(limit.max) {
        return Ok(None);
    }
    warn();
    Ok(Some(left.saturating_add(999) / 1000))
}

fn warn() {
    tracing::warn!(
        r#type = "rate-limit.exceeded",
        surface = SURFACE,
        "A card was declined too often."
    );
}

/// Counts a card that was declined. It is stored by itself, before what the delivery is about: when that has to come
/// again, the card has still been declined only once.
pub(super) async fn record(
    db: &mut Session,
    delivery: &Delivery,
    limit: Limit,
) -> Result<(), Trouble> {
    let Some((card, facts)) = declined(delivery) else {
        return Ok(());
    };
    db.begin().await?;
    let receipt: [Param<'_>; 2] = [(&delivery.id, Type::TEXT), (&facts, Type::TEXT)];
    if db.execute(RECEIVE, &receipt).await? == 0 {
        let known = db.query(RECEIVED, &[(&delivery.id, Type::TEXT)]).await?;
        let known: Option<&str> = known.first().and_then(|row| row.try_get(0).ok());
        if known != Some(&*facts) {
            return Err(Trouble::of("the same delivery told of another card before"));
        }
        return Ok(db.commit().await?);
    }
    if limit.disabled {
        return Ok(db.commit().await?);
    }
    let at = now();
    let until = match time::parse(&at) {
        Parsed::Ms(ms) => time::iso(ms.saturating_add(limit.window_ms)),
        Parsed::NaN | Parsed::Unknown => None,
    };
    let until = until.ok_or_else(|| Trouble::of("the window of declined cards has no end"))?;
    let of: [Param<'_>; 3] = [(&card, Type::TEXT), (&at, Type::TEXT), (&until, Type::TEXT)];
    let count = db.query(COUNT, &of).await?;
    let count: Option<i32> = count.first().and_then(|row| row.try_get(0).ok());
    // The receipts stay: a delivery that comes late never declines a card again.
    db.execute(FORGET, &[(&at, Type::TEXT)]).await?;
    db.commit().await?;
    if count.is_some_and(|count| i64::from(count) > i64::from(limit.max)) {
        warn();
    }
    Ok(())
}
