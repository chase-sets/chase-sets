//! What a connection to eBay rests on: where sellers sign in, the credential eBay gave for one, and what its
//! seller chose there. `setupResolver` and `credentialAuthority` of `index.ts`, and the part of `policy-authority.ts`
//! that is eBay's.

use super::{Changing, Past, conflict};
use crate::{NAME, inbound::on};
use chase_sets_api_mounts::Answer;
use chase_sets_channels_ebay::{Custody, postgres::granted, settings::Unusable};
use chase_sets_channels_ebay_setup_check_runner::postgres::selection;
use chase_sets_projection_runner::postgres::Handler;
use std::sync::Arc;

/// In which of its environments eBay sellers can sign in here, or `off`.
pub const NAMED: &str = "NATIVE_EBAY_ENVIRONMENT";

/// eBay as this host may use it, or none where `NAMED` is not set. Then the TypeScript API answers for it.
///
/// What `NAMED` says has to be what the other settings come to, so that no host asks an eBay it was not meant to.
pub fn read<'a>(set: impl Fn(&str) -> Option<&'a str>) -> Result<Option<Custody>, Unusable> {
    let Some(named) = set(NAMED) else {
        return Ok(None);
    };
    let custody = Custody::read(&set)?;
    if named != environment(&custody).unwrap_or("off") {
        return Err((NAMED, "is not what the other settings of eBay come to"));
    }
    Ok(Some(custody))
}

/// Which of eBay's environments sellers sign in at.
pub fn environment(custody: &Custody) -> Option<&'static str> {
    let ebay = custody.ebay.as_ref()?;
    Some(ebay.environment().as_str())
}

impl Changing<'_> {
    /// Why one that is set up cannot begin to sell. The choice of a setup names a credential and begins it, and
    /// nothing that is sent here can.
    pub(super) fn unnamed(&self, custody: &Custody, past: &Past<'_>) -> Answer {
        conflict(match environment(custody) {
            Some(here) if here == past.known.environment => "credential-not-current",
            _ => "provider-setup-not-registered",
        })
    }

    /// Why one that is paused cannot sell again, as far as that is up to eBay. Whatever keeps its credential or its
    /// seller's choice from being read, they are told the same.
    pub(super) async fn unallowed(
        &self,
        custody: &Arc<Custody>,
        past: &Past<'_>,
    ) -> Option<Answer> {
        if environment(custody) != Some(past.known.environment) {
            return Some(conflict("provider-setup-not-registered"));
        }
        let Some(reference) = past.reference.map(str::to_owned) else {
            return Some(conflict("credential-not-current"));
        };
        let custody = Arc::clone(custody);
        let of = || (self.which.account.to_owned(), self.which.id.to_owned());
        let (account, id) = of();
        let look = async move |handler: &mut Handler<'_>| {
            let granted = granted(handler, &custody, &account, &id).await?;
            Ok(granted.is_ok_and(|grant| grant.credential.envelope.row_id == reference))
        };
        if !matches!(on(self.fence.db, NAME, look).await, Ok((true, _))) {
            return Some(conflict("credential-not-current"));
        }
        let (account, id) = of();
        let look = async move |handler: &mut Handler<'_>| {
            Ok(selection(handler, &account, &id).await?.is_some())
        };
        if !matches!(on(self.fence.db, NAME, look).await, Ok((true, _))) {
            return Some(conflict("required-policy-incomplete"));
        }
        past.places.is_empty().then(|| conflict("binding-required"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_channels_ebay::settings::{
        CLIENT_ID, CLIENT_SECRET, ENVIRONMENT, KEYRING, PRODUCTION, RU_NAME,
    };

    const APPLICATION: [(&str, &str); 3] = [
        (CLIENT_ID, "client"),
        (CLIENT_SECRET, "secret"),
        (RU_NAME, "ru-name"),
    ];

    /// Where sellers sign in by these settings, or the one that cannot be used.
    fn told(
        given: &[&[(&'static str, &'static str)]],
    ) -> Result<Option<Option<&'static str>>, &'static str> {
        let given = given.concat();
        let read = read(|name| {
            let found = given.iter().find(|(given, _)| *given == name);
            found.map(|(_, value)| *value)
        });
        let custody = read.map_err(|(name, _)| name)?;
        Ok(custody.as_ref().map(environment))
    }

    #[test]
    fn a_host_says_which_ebay_it_was_meant_to_ask() {
        let live = [(ENVIRONMENT, "production"), (PRODUCTION, "true")];
        for (named, others, right) in [
            ("off", &[][..], Ok(Some(None))),
            ("sandbox", &APPLICATION, Ok(Some(Some("sandbox")))),
            ("off", &APPLICATION, Err(NAMED)),
            ("sandbox", &[], Err(NAMED)),
            ("Sandbox", &APPLICATION, Err(NAMED)),
            ("", &[], Err(NAMED)),
            ("production", &APPLICATION, Err(NAMED)),
        ] {
            assert_eq!(told(&[&[(NAMED, named)], others]), right, "{named}");
        }
        let production = [(NAMED, "production")];
        let right = Ok(Some(Some("production")));
        assert_eq!(told(&[&production, &live, &APPLICATION]), right);
        // Neither half of it is enough, and nothing else is asked for real sellers.
        for half in &live {
            let told = told(&[&production, &[*half], &APPLICATION]);
            assert_eq!(told, Err(NAMED), "{half:?}");
        }
        let sandbox = [(NAMED, "sandbox")];
        assert_eq!(told(&[&sandbox, &live, &APPLICATION]), Err(NAMED));
    }

    #[test]
    fn without_a_name_the_other_settings_are_nobodys_business_here() {
        assert_eq!(told(&[&APPLICATION, &[(KEYRING, "{}")]]), Ok(None));
        assert_eq!(
            told(&[&[(NAMED, "sandbox")], &APPLICATION, &[(KEYRING, "{}")]]),
            Err(KEYRING)
        );
    }
}
