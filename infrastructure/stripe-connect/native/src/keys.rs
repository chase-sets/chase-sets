//! What a key of Stripe's is for, by the beginning Stripe gives it. These are the beginnings of
//! `STRIPE_KEY_CASES` in `scripts/stripe-key-mode.mjs`, whose test compares the two tables and allows
//! native code no other place that tells keys apart.

/// What a secret key is for: `classifyStripeKeys`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyKind {
    pub is_live: bool,
    pub is_restricted: bool,
}

const fn kind(is_live: bool, is_restricted: bool) -> KeyKind {
    KeyKind {
        is_live,
        is_restricted,
    }
}

const SECRET: [(&str, KeyKind); 4] = [
    ("sk_test_", kind(false, false)),
    ("sk_live_", kind(true, false)),
    ("rk_test_", kind(false, true)),
    ("rk_live_", kind(true, true)),
];

/// Whether each is live.
const PUBLISHABLE: [(&str, bool); 2] = [("pk_test_", false), ("pk_live_", true)];

fn of<T: Copy>(table: &[(&str, T)], key: &str) -> Option<T> {
    let mut found = table.iter().filter(|(start, _)| key.starts_with(start));
    found.next().map(|(_, told)| *told)
}

/// None for a text that is no secret key of Stripe's.
pub fn key_kind(key: &str) -> Option<KeyKind> {
    of(&SECRET, key)
}

/// Whether a publishable key is live. None for a text that is no such key.
pub fn is_live_publishable(key: &str) -> Option<bool> {
    of(&PUBLISHABLE, key)
}
