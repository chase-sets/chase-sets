//! The ways to sign in that somebody switched off for a person: `features/sign-in/api/switched-off-methods.ts`.
//!
//! Identity's own database is asked, because Auth's copy may be behind. Where it cannot be asked nobody is signed in.
//! Whoever signs in is asked of before anything of theirs changes, and is answered as for a proof that is no good.

use crate::{
    changes::{Changes, Ended},
    social,
};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::Pool;
use chase_sets_identity_api::switched_off;

/// What Identity calls the login of any other company.
pub const COMPANY: &str = "social-login";

/// `identityMethodOf`
fn way_of(method: &str) -> &str {
    match social::NAMES.contains(&method) {
        true => COMPANY,
        false => method,
    }
}

/// `isSignInMethodSwitchedOff`
pub async fn is_off(identity: &Pool, user: &str, method: &str) -> Result<bool, Failed> {
    Ok(switched_off(identity, user).await?.has(way_of(method)))
}

/// What becomes of a way that somebody signed in adds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Added {
    /// Nobody switched it off.
    IsOn,
    /// It was off, and is on again by this.
    TurnsOn,
    /// It is off, and is what their own sign-in began with.
    Refused,
}

/// `readMethodAddition`. `session` is their own sign-in.
pub async fn added(
    changes: &Changes<'_>,
    identity: &Pool,
    (user, session): (&str, Option<&str>),
    method: &str,
) -> Result<Added, Ended> {
    if !is_off(identity, user, method).await? {
        return Ok(Added::IsOn);
    }
    let began = match session {
        Some(session) => changes.began_with(session).await?,
        None => None,
    };
    Ok(to_add(began.as_deref(), method))
}

/// Of one that is off.
fn to_add(began: Option<&str>, method: &str) -> Added {
    let began = began.filter(|began| !began.is_empty());
    match began.is_some_and(|began| way_of(began) != way_of(method)) {
        true => Added::TurnsOn,
        false => Added::Refused,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_another_way_turns_one_on_again() {
        for (began, method, wanted) in [
            (Some("magic-link"), "password", Added::TurnsOn),
            (Some("google"), "passkey", Added::TurnsOn),
            (Some("passkey"), "google", Added::TurnsOn),
            (Some("password"), "password", Added::Refused),
            // To Identity these are one way.
            (Some("google"), "facebook", Added::Refused),
            (Some(""), "password", Added::Refused),
            (None, "password", Added::Refused),
        ] {
            assert_eq!(to_add(began, method), wanted, "{began:?} {method}");
        }
    }
}
