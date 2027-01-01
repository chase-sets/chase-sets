//! The password of the platform's own administrator, which each release stores as the settings have it:
//! `bootstrapPlatformAdminPassword` of `support/runtime-support/production-bootstrap.ts`. No route leads here.

use crate::{
    passwords::Stored,
    secrets::{Compared, Passwords, Turn},
    strength::weakness,
};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;

/// `upsertPasswordCredential`
const SET: &str = "INSERT INTO identity_password_credentials \
        (credential_id, user_id, secret_hash, created_at, updated_at) \
    VALUES ($1, $2, $3, now(), now()) \
    ON CONFLICT (credential_id) DO UPDATE \
        SET user_id = EXCLUDED.user_id, secret_hash = EXCLUDED.secret_hash, updated_at = now() \
    RETURNING credential_id";

/// Why a weak password is refused, unless it is the one they have.
pub const WEAK: &str =
    "PLATFORM_ADMIN_PASSWORD is too short or too easy to guess for a new password";

/// `user` and `credential` are Identity's ids of them and of this password.
pub async fn set_password(
    db: &Pool,
    user: &str,
    credential: &str,
    password: &str,
) -> Result<(), Failed> {
    let passwords = Passwords::new();
    let turn = turn(&passwords).await?;
    // Somebody may have chosen it before weak ones were refused, and a release must not lock them out.
    let turn = match weakness(password) {
        None => turn,
        Some(_) => {
            let stored = Stored::of(db, user).await?.map(|stored| stored.hash);
            match turn.compare(password.to_owned(), stored).await? {
                (Compared::Right(_), turn) => turn,
                (Compared::Wrong, _) => return Err(Failed(WEAK.into())),
            }
        }
    };
    let hash = turn.hash(password.to_owned()).await?;
    let of = [credential, user, &hash].map(Bind::Text);
    rows::all(db, SET, &of).await?;
    Ok(())
}

async fn turn(passwords: &Passwords) -> Result<Turn, Failed> {
    let turn = passwords.turn().await?;
    turn.ok_or_else(|| Failed("no password could be hashed in time".into()))
}
