//! Whether Auth withheld a permission until the member's email is verified, so a page can offer
//! Verify your email in place of the action (contracts/auth-context's
//! `permissionAwaitsEmailVerification`), and the sign-in that verifies it
//! (`emailVerificationSignInHref`).
//!
//! Auth's session says which permissions it withheld and why (`withheldPermissions`); this reads
//! that and grants nothing.

use corten::Route;
use platform::api::Actor;

use crate::{
    app::url,
    sign_in::{Ask, Method},
};

/// The marker on a sign-in's return that names the action the member verifies their email to
/// finish (`EMAIL_VERIFICATION_RETURN_PARAMETER`).
pub const RETURN_PARAMETER: &str = "verifyEmail";

/// What the member verifies their email to do (`EmailVerificationPurpose`, and the pilot's own
/// [`Purpose::Sell`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Purpose {
    CancelPurchase,
    PayCheckout,
    PayPurchase,
    /// List, price or accept an offer.
    Sell,
}

impl Purpose {
    pub fn key(self) -> &'static str {
        match self {
            Purpose::CancelPurchase => "cancel-purchase",
            Purpose::PayCheckout => "pay-checkout",
            Purpose::PayPurchase => "pay-purchase",
            Purpose::Sell => "sell",
        }
    }
}

/// Auth's reason for a permission it withholds until the member's email is verified.
const REASON: &str = "email_verification_required";

/// True only when Auth withheld `permission` from the actor pending email verification.
pub fn awaits(actor: &Actor, permission: &str) -> bool {
    actor.withheld(permission, REASON)
}

/// The sign-in that emails a magic link and, once it is opened (which verifies the email), returns
/// to `return_path` marked with `purpose`.
pub fn sign_in_href(return_path: &str, purpose: Purpose) -> String {
    sign_in(return_path, purpose).href()
}

/// The sign-in of [`sign_in_href`], to redirect to.
pub fn sign_in(return_path: &str, purpose: Purpose) -> url::SignIn {
    let marker = format!("{RETURN_PARAMETER}={}", purpose.key());
    let query = return_path.split_once('?').map(|(_, query)| query);
    // A page opened from this sign-in is marked already.
    let return_to = match query {
        Some(query) if query.split('&').any(|pair| pair == marker) => return_path.to_owned(),
        Some(_) => format!("{return_path}&{marker}"),
        None => format!("{return_path}?{marker}"),
    };
    let ask = Ask { return_to: Some(return_to), sign_in_method: Some(Method::MagicLink.key().into()), ..Ask::default() };
    url::SignIn { ask }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn actor(withheld: &[(&str, &str)]) -> Actor {
        Actor {
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            role_key: "owner".into(),
            permissions: vec!["orders.view".into()],
            session_id: "ses_1".into(),
            withheld_permissions: withheld
                .iter()
                .map(|(permission, reason)| platform::api::WithheldPermission {
                    permission: (*permission).into(),
                    reason: (*reason).into(),
                })
                .collect(),
        }
    }

    #[test]
    fn only_a_permission_auth_withheld_for_the_email_awaits_verification() {
        assert!(awaits(&actor(&[("orders.manage", REASON)]), "orders.manage"));
        // Nothing withheld (a verified member, an agent), another permission, or another reason.
        assert!(!awaits(&actor(&[]), "orders.manage"));
        assert!(!awaits(&actor(&[("orders.manage", REASON)]), "listings.manage"));
        assert!(!awaits(&actor(&[("orders.manage", "another_reason")]), "orders.manage"));
        // An actor that holds the permission is never asked to verify for it.
        let mut holder = actor(&[("orders.manage", REASON)]);
        holder.permissions.push("orders.manage".into());
        assert!(!awaits(&holder, "orders.manage"));
    }

    #[test]
    fn a_session_whose_withheld_permissions_are_null_or_absent_withholds_nothing() {
        let base = r#""userId":"usr_1","accountId":"acc_1","roleKey":"owner","permissions":["orders.view"]"#;
        for json in [format!("{{{base}}}"), format!(r#"{{{base},"withheldPermissions":null}}"#)] {
            let actor: Actor = serde_json::from_str(&json).unwrap();
            assert!(actor.withheld_permissions.is_empty(), "{json}");
        }
        let json = format!(r#"{{{base},"withheldPermissions":[{{"permission":"orders.manage","reason":"{REASON}"}}]}}"#);
        assert!(awaits(&serde_json::from_str(&json).unwrap(), "orders.manage"));
    }

    #[test]
    fn the_sign_in_emails_a_link_and_returns_marked() {
        assert_eq!(
            sign_in_href("/account/purchases/ord_1", Purpose::CancelPurchase),
            "/sign-in?returnTo=%2Faccount%2Fpurchases%2Ford_1%3FverifyEmail%3Dcancel-purchase&signInMethod=magic-link"
        );
        assert_eq!(
            sign_in_href("/checkout/buy/session/chk_1", Purpose::PayCheckout),
            "/sign-in?returnTo=%2Fcheckout%2Fbuy%2Fsession%2Fchk_1%3FverifyEmail%3Dpay-checkout&signInMethod=magic-link"
        );
        assert_eq!(
            sign_in_href("/account/purchases/ord_1", Purpose::PayPurchase),
            "/sign-in?returnTo=%2Faccount%2Fpurchases%2Ford_1%3FverifyEmail%3Dpay-purchase&signInMethod=magic-link"
        );
        // A page with a query keeps it, and one marked already is marked once.
        let marked = "/sign-in?returnTo=%2Fitems%2Fpikachu%3Fmarket%3Dsell%26verifyEmail%3Dsell&signInMethod=magic-link";
        assert_eq!(sign_in_href("/items/pikachu?market=sell", Purpose::Sell), marked);
        assert_eq!(sign_in_href("/items/pikachu?market=sell&verifyEmail=sell", Purpose::Sell), marked);
    }
}
