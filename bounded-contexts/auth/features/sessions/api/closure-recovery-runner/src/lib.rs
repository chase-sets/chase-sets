//! Auth's `auth.session-closure-recovery` as a leased job: it closes what other stores still hold for sign-ins that
//! have ended, where the request that ended one could not. See the README for what differs from the incumbent.
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// The events that end a sign-in (`sessionEndingEventTypes`).
pub const ENDINGS: [&str; 2] = ["auth.session.revoked", "auth.session.expired"];

/// The stream of the sign-in that a key stands for (`sessionOwnerKey`, the other way round).
pub fn stream(key: &str) -> Option<String> {
    let id = key.strip_prefix("session/").filter(|id| !id.is_empty())?;
    Some(format!("auth.session-{id}"))
}

/// What a pass calls a key it could not close: a hash, so that no log names a sign-in.
pub fn item(key: &str) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(key);
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}
