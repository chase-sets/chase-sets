//! How often each provider is asked what it offers, as `provider-refresh-cadence.ts` has it.

/// `PROVIDER_REFRESH_CADENCE_CONFIG`: each provider, whether it is asked on a schedule
/// or only by an operator, whether asking it spends credits, and the hours between its
/// turns.
pub const CADENCES: [(&str, bool, bool, i64); 9] = [
    ("tcgdex", true, false, 6),
    ("mtgjson", true, false, 24),
    ("lorcanajson", true, false, 24),
    ("lorcast", true, false, 12),
    ("scryfall", true, false, 24),
    ("ygoprodeck", true, false, 24),
    ("ygojson", true, false, 24),
    ("scrydex", false, true, 7 * 24),
    ("tcgplayer", false, false, 7 * 24),
];

/// [`CADENCES`] as [`RECONCILE`] is bound to them: the providers, whether each is on a schedule,
/// whether it spends credits, and the milliseconds between its turns.
pub fn cadences() -> (Vec<&'static str>, Vec<bool>, Vec<bool>, Vec<i64>) {
    let hour = 60 * 60 * 1_000;
    (
        CADENCES.map(|(provider, ..)| provider).to_vec(),
        CADENCES.map(|(_, scheduled, ..)| scheduled).to_vec(),
        CADENCES.map(|(_, _, credits, _)| credits).to_vec(),
        CADENCES.map(|(.., hours)| hours * hour).to_vec(),
    )
}

/// `reconcileProviderRefreshSchedules`, all at once.
pub const RECONCILE: &str = "INSERT INTO catalog_provider_refresh_schedule (
         provider_key, schedule_enabled, manual_only, credit_aware, interval_ms, paused, updated_at
       )
       SELECT provider_key, schedule_enabled, NOT schedule_enabled, credit_aware, interval_ms, false, now()
       FROM unnest($1::text[], $2::boolean[], $3::boolean[], $4::bigint[])
         AS cadence (provider_key, schedule_enabled, credit_aware, interval_ms)
       ON CONFLICT (provider_key) DO UPDATE SET
         schedule_enabled = EXCLUDED.schedule_enabled,
         manual_only = EXCLUDED.manual_only,
         credit_aware = EXCLUDED.credit_aware,
         interval_ms = EXCLUDED.interval_ms,
         updated_at = now()";
