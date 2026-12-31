//! Whether buyers can check out yet: `createCheckoutClosedMiddleware`. Every route it is in front of asks
//! here once it knows who calls and before it reads the body, whichever context the route is of.

use crate::Answer;
use http::StatusCode;

/// The setting. A context with such a route needs it, so that a host never serves one without having been
/// told.
pub const CLOSED: &str = "CHASE_SETS_CHECKOUT_CLOSED";
pub const NOT_OPEN: &str = "Checkout is closed until public launch.";
/// What a refusal is logged as, with its `route`, `method` and `actorKind`.
pub const REFUSAL: &str = "checkout_closed_refusal";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Checkout {
    Open,
    Closed,
}

impl Checkout {
    /// Nobody checks out by mistake: whatever does not say that it is open is closed.
    pub fn told(setting: Option<&str>) -> Self {
        let said = setting.map(str::to_lowercase);
        match said.as_deref() {
            Some("0" | "false" | "no" | "off") => Self::Open,
            _ => Self::Closed,
        }
    }

    /// What a signed-in caller is told while it is closed.
    pub fn refusal(self) -> Option<Answer> {
        let status = StatusCode::SERVICE_UNAVAILABLE;
        let refused = || Answer::error(status, "checkout_closed", NOT_OPEN);
        (self == Self::Closed).then(refused)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkout_is_open_only_where_the_setting_says_so() {
        for (said, checkout) in [
            (None, Checkout::Closed),
            (Some(""), Checkout::Closed),
            (Some("true"), Checkout::Closed),
            (Some("perhaps"), Checkout::Closed),
            (Some("False"), Checkout::Open),
            (Some("0"), Checkout::Open),
            (Some("no"), Checkout::Open),
            (Some("off"), Checkout::Open),
        ] {
            assert_eq!(Checkout::told(said), checkout, "{said:?}");
        }
        assert_eq!(Checkout::Open.refusal(), None);
        let refused = Checkout::Closed.refusal().unwrap();
        assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(refused.body["error"]["code"], "checkout_closed");
    }
}
